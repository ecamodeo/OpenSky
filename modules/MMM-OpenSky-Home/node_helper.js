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
  }
});
