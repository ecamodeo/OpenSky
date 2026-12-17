/* MMM-OpenSky-Home node helper: the photo card.
 * - PHOTO_INIT {provider, folder, usb, url} → sets up the photo source (folder/USB by default, or Immich)
 * - PHOTO_NEXT → PHOTO {photos: [{id, date, place, portrait}]} | PHOTO_ERROR {message}
 * - GET /opensky-photo/<id> → the image (ids are opaque; file paths and Immich keys never reach the screen)
 */
const NodeHelper = require("node_helper");
const path = require("path");
const lib = (f) => require(path.join(global.root_path, "modules", "opensky-lib", f));
const { createPhotoSource } = lib("photos.js");
const { secret } = lib("secrets.js");

module.exports = NodeHelper.create({
  start() {
    this.source = null;
    this.expressApp.get("/opensky-photo/:id", async (req, res) => {
      if (!this.source || !/^[A-Za-z0-9-]{8,64}$/.test(req.params.id)) return res.sendStatus(404);
      try {
        const img = await this.source.image(req.params.id);
        if (!img) return res.sendStatus(404);
        res.set("Content-Type", img.type);
        res.set("Cache-Control", "max-age=3600");
        res.send(img.body);
      } catch (e) {
        res.sendStatus(504);
      }
    });
    // HA person entity's picture (opt-in: only `person.*` allowed). The browser's <img> never sees the HA
    // token. Cache a bit so the Home refresh doesn't hammer HA every poll.
    this.expressApp.get("/opensky-presence-avatar/:entity", async (req, res) => {
      const entity = String(req.params.entity || "");
      if (!/^person\.[A-Za-z0-9_-]{1,120}$/.test(entity)) return res.sendStatus(400);
      const haUrl = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
      const token = secret("homeassistant.token");
      if (!haUrl || !token) return res.sendStatus(503);
      try {
        const stateR = await fetch(`${haUrl}/api/states/${encodeURIComponent(entity)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
        if (!stateR.ok) return res.sendStatus(stateR.status);
        const d = await stateR.json();
        const pic = d.attributes && d.attributes.entity_picture;
        if (!pic) return res.sendStatus(404);
        const picUrl = /^https?:/.test(pic) ? pic : `${haUrl}${pic}`;
        const imgR = await fetch(picUrl, { headers: picUrl.startsWith(haUrl) ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(10000) });
        if (!imgR.ok) return res.sendStatus(imgR.status);
        res.set("Content-Type", imgR.headers.get("content-type") || "image/jpeg");
        res.set("Cache-Control", "max-age=300");   // 5-min cache; presence refreshes every 30s so this is fine
        res.send(Buffer.from(await imgR.arrayBuffer()));
      } catch (e) { res.sendStatus(502); }
    });
    // Single-frame snapshot from a Home Assistant camera entity — the token never leaves the Pi. We
    // intentionally don't stream MJPEG here: decoding a continuous stream kept the Pi's fans spinning.
    // The client refreshes <img>.src on a timer instead, so a fresh frame is fetched every few seconds.
    this.expressApp.get("/opensky-camera/:entity", async (req, res) => {
      const entity = String(req.params.entity || "");
      if (!/^camera\.[A-Za-z0-9_-]{1,120}$/.test(entity)) return res.sendStatus(400);
      const haUrl = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
      const token = secret("homeassistant.token");
      if (!haUrl || !token) return res.sendStatus(503);
      try {
        const r = await fetch(`${haUrl}/api/camera_proxy/${encodeURIComponent(entity)}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000)
        });
        if (!r.ok) return res.sendStatus(r.status);
        res.set("Content-Type", r.headers.get("content-type") || "image/jpeg");
        res.set("Cache-Control", "no-store");
        res.send(Buffer.from(await r.arrayBuffer()));
      } catch (e) { res.sendStatus(502); }
    });
  },

  async socketNotificationReceived(n, p) {
    if (n === "PHOTO_INIT") {
      this.settings = p || {};
      this.source = createPhotoSource(this.settings, secret);
    } else if (n === "PHOTO_NEXT") {
      if (!this.source) return this.sendSocketNotification("PHOTO_ERROR", { message: "Photos aren't set up" });
      try {
        this.sendSocketNotification("PHOTO", await this.source.next());
      } catch (e) {
        const folder = this.settings.provider === "immich" ? null : (this.settings.folder || "~/Pictures");
        const message = /no photos/.test(e.message) && folder
          ? `Add photos from your phone\nSettings → Set up from your phone → Photos\nor put them in ${folder} on the Pi${this.settings.usb !== false ? ", or a folder named OpenSky on a USB stick" : ""}`
          : e.message;
        this.sendSocketNotification("PHOTO_ERROR", { message });
      }
    } else if (n === "PRESENCE_REFRESH") {
      try {
        const members = Array.isArray(p && p.members) ? p.members : [];
        const res = await this._fetchPresence(members);
        this.sendSocketNotification("PRESENCE", { members: res });
      } catch (e) {
        this.sendSocketNotification("PRESENCE_ERROR", { message: e.message });
      }
    } else if (n === "PHOTO_SEND") {
      try {
        await this._sendPhotoToPhone(p);
        this.sendSocketNotification("PHOTO_SENT", { name: p && p.name });
      } catch (e) {
        this.sendSocketNotification("PHOTO_SEND_ERROR", { message: e.message });
      }
    }
  },

  // Create a 30-day Immich shared link for the asset, then fire an HA mobile-app notification with the
  // image attached and the shared link as a tap-to-open URL. HA fetches the image on LAN (via the
  // shared-link key — no API key leaked into the push), so the phone sees the photo even when off home
  // WiFi. Shared links persist for 30 days so the tap-to-open still works later.
  async _sendPhotoToPhone(p) {
    if (!p || !p.assetId || !p.haNotify) throw new Error("bad send request");
    const photosCfg = this.settings || {};
    if (photosCfg.provider !== "immich") throw new Error("send-to-phone only works with the Immich photo provider");
    const immichUrl = String(photosCfg.url || "").replace(/\/+$/, "");
    const apiKey = secret("photos.immich.apiKey");
    const haUrl = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
    const haToken = secret("homeassistant.token");
    if (!immichUrl || !apiKey) throw new Error("Immich isn't set up");
    if (!haUrl || !haToken) throw new Error("Home Assistant isn't set up");

    const expiresAt = new Date(Date.now() + 30 * 86400e3).toISOString();
    const linkRes = await fetch(`${immichUrl}/api/shared-links`, {
      method: "POST",
      headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "INDIVIDUAL", assetIds: [p.assetId], expiresAt, showMetadata: true, allowDownload: true, allowUpload: false }),
      signal: AbortSignal.timeout(15000)
    });
    if (!linkRes.ok) throw new Error(`Immich shared-link HTTP ${linkRes.status}`);
    const link = await linkRes.json();
    const key = link && link.key;
    if (!key) throw new Error("Immich returned no shared-link key");

    const imageUrl = `${immichUrl}/api/assets/${encodeURIComponent(p.assetId)}/thumbnail?size=preview&key=${encodeURIComponent(key)}`;
    const tapUrl = `${immichUrl}/share/${encodeURIComponent(key)}`;
    const notifyRes = await fetch(`${haUrl}/api/services/notify/${encodeURIComponent(p.haNotify)}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${haToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Photo from OpenSky",
        message: "Tap to open",
        data: { image: imageUrl, url: tapUrl, attachment: { url: imageUrl, "content-type": "jpeg" } }
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (notifyRes.status === 401) throw new Error("HA refused the token");
    if (!notifyRes.ok) throw new Error(`HA notify HTTP ${notifyRes.status}`);
  },

  // Poll HA for each presence member's person/device_tracker entity. Returns per-member:
  //   { name, entity, state (raw HA state), label (friendly: Home/Away/Driving/zone), since (ISO), hasPhoto }
  // The client turns label + since + color into pills. `since` is included unconditionally; the client
  // decides when to surface it ("only when > 10 min", etc).
  async _fetchPresence(members) {
    const haUrl = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
    const token = secret("homeassistant.token");
    if (!haUrl || !token) throw new Error("Home Assistant isn't set up");
    const headers = { Authorization: `Bearer ${token}` };
    const stateOf = async (entity) => {
      if (!entity) return null;
      try {
        const r = await fetch(`${haUrl}/api/states/${encodeURIComponent(entity)}`, { headers, signal: AbortSignal.timeout(10000) });
        if (!r.ok) return null;
        return r.json();
      } catch (e) { return null; }
    };
    const prettyZone = (s) => {
      if (!s || s === "home" || s === "not_home" || s === "unknown") return s;
      // Zones usually arrive already titled ("Blackbird", "Gio's Apt"); titleize slugs just in case.
      if (/^[a-z0-9_]+$/.test(s)) return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
      return s;
    };
    return Promise.all(members.map(async (m) => {
      // Fetch person first; it carries `source` (or `device_trackers`) pointing at the underlying
      // device_tracker where rich attrs (battery_level, at_loc_since, in_zones) actually live.
      const primary = await stateOf(m.entity);
      if (!primary) return { name: m.name, entity: m.entity, state: null, label: "Unreachable", since: null, battery: null, batteryLow: false, hasPhoto: false };
      const attrs = primary.attributes || {};
      const trackerId = m.life360Entity || attrs.source || (Array.isArray(attrs.device_trackers) && attrs.device_trackers[0]) || null;
      const secondary = await stateOf(trackerId);
      const state = String(primary.state || "unknown");
      const sec = secondary && secondary.attributes || {};
      const moving = !!(sec.moving === true || sec.driving === true || Number(sec.speed) > 1 || attrs.moving === true || attrs.driving === true || Number(attrs.speed) > 1);
      // Life360 device_tracker exposes in_zones (["zone.blackbird"]) and at_loc_since (ISO of arrival).
      // These are more accurate than person.state + last_changed, which resets whenever any attr updates.
      // When in_zones is empty but Life360 recognizes a saved place ("Gio's Apt (Family)"), use that —
      // strip the trailing " (Circle)" annotation which is Life360's share-circle label, not the place.
      const inZones = Array.isArray(sec.in_zones) ? sec.in_zones : (Array.isArray(attrs.in_zones) ? attrs.in_zones : []);
      const zoneFromZones = inZones.length ? prettyZone(String(inZones[0]).replace(/^zone\./, "")) : null;
      const placeRaw = sec.place || attrs.place || null;
      const placeClean = placeRaw ? String(placeRaw).replace(/\s*\([^)]*\)\s*$/, "").trim() || null : null;
      const zone = zoneFromZones || placeClean || prettyZone(state);
      let label;
      if (state === "home") label = "Home";
      else if (state === "not_home") label = moving ? "Driving" : (placeClean || "Away");
      else label = moving ? "Driving" : zone;
      const batteryRaw = attrs.battery_level != null ? attrs.battery_level : sec.battery_level;
      const battery = batteryRaw == null ? null : Math.round(Number(batteryRaw));
      const since = sec.at_loc_since || attrs.at_loc_since || primary.last_changed || null;
      return {
        name: m.name, entity: m.entity, state, label,
        since,
        battery, batteryLow: battery != null && battery <= 20,
        hasPhoto: !!attrs.entity_picture
      };
    }));
  }
});
