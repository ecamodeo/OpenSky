/* MMM-OpenSky-Rooms node helper — talks to Home Assistant.
 *   ROOMS_INIT { entities, refreshSeconds } → starts polling, answers ROOMS_STATE { states }
 *   ROOMS_TOGGLE { entity }                 → POST /api/services/<domain>/toggle, then refreshes
 *
 * HA address + long-lived token: secrets.json → homeassistant.url / homeassistant.token.
 */
const path = require("path");
const NodeHelper = require("node_helper");
const { secret } = require(path.join(global.root_path, "modules", "opensky-lib", "secrets.js"));

module.exports = NodeHelper.create({
  start() {
    this.entities = [];
    this.refreshMs = 10000;
    this.timer = null;
  },

  async socketNotificationReceived(n, p) {
    if (n === "ROOMS_INIT") {
      this.entities = (p && Array.isArray(p.entities)) ? p.entities.filter(Boolean) : [];
      this.refreshMs = Math.max(5, Number(p && p.refreshSeconds) || 10) * 1000;
      clearInterval(this.timer);
      await this.poll();
      this.timer = setInterval(() => this.poll(), this.refreshMs);
    } else if (n === "ROOMS_BRIGHTNESS" && p && p.entity) {
      try {
        await this.setBrightness(p.entity, Number(p.brightnessPct));
        await new Promise((resolve) => setTimeout(resolve, 200));
        const states = await this.fetchStates([p.entity]);
        this.sendSocketNotification("ROOMS_STATE", { states });
      } catch (e) {
        this.sendSocketNotification("ROOMS_ERROR", { message: e.message });
      }
    } else if (n === "ROOMS_ALL_OFF" && p && Array.isArray(p.entities)) {
      try {
        await this.allOff(p.entities);
        await new Promise((resolve) => setTimeout(resolve, 250));
        const states = await this.fetchStates(p.entities);
        this.sendSocketNotification("ROOMS_STATE", { states });
      } catch (e) {
        this.sendSocketNotification("ROOMS_ERROR", { message: e.message });
      }
    } else if (n === "ROOMS_TOGGLE" && p && p.entity) {
      try {
        await this.toggle(p.entity);
        // Brief settle delay — HA needs ~100-300 ms to apply the state change. Without it our follow-up
        // read sometimes returns the pre-toggle state, which would then overwrite the optimistic UI.
        await new Promise((resolve) => setTimeout(resolve, 250));
        const states = await this.fetchStates([p.entity]);
        this.sendSocketNotification("ROOMS_STATE", { states });
      } catch (e) {
        this.sendSocketNotification("ROOMS_ERROR", { message: e.message });
      }
    }
  },

  async poll() {
    if (!this.entities.length) return;
    try {
      const states = await this.fetchStates(this.entities);
      this.sendSocketNotification("ROOMS_STATE", { states });
    } catch (e) {
      this.sendSocketNotification("ROOMS_ERROR", { message: e.message });
    }
  },

  async fetchStates(entities) {
    const url = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
    const token = secret("homeassistant.token");
    if (!url || !token) throw new Error("Home Assistant isn't set up — add homeassistant.url and homeassistant.token to secrets.json");
    const headers = { Authorization: `Bearer ${token}` };
    const out = {};
    // Parallel per-entity GETs. HA also exposes a bulk /api/states (returns everything) but for N=10..30 the
    // per-entity path is simpler and roughly as fast.
    await Promise.all(entities.map(async (entity) => {
      try {
        const r = await fetch(`${url}/api/states/${encodeURIComponent(entity)}`, { headers, signal: AbortSignal.timeout(8000) });
        if (!r.ok) { out[entity] = { state: "unavailable", attrs: {}, lastChanged: null }; return; }
        const d = await r.json();
        out[entity] = { state: String(d.state || "unknown"), attrs: d.attributes || {}, lastChanged: d.last_changed || null };
      } catch (e) {
        out[entity] = { state: "unavailable", attrs: {}, lastChanged: null };
      }
    }));
    return out;
  },

  // POST /api/services/<domain>/toggle for anything with a toggle action; lock uses lock/unlock pair based
  // on current state (fetch inline). Switches and lights support toggle natively.
  async toggle(entity) {
    const url = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
    const token = secret("homeassistant.token");
    if (!url || !token) throw new Error("Home Assistant isn't set up");
    const domain = String(entity.split(".")[0] || "");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    let service;
    if (domain === "lock") {
      const cur = await fetch(`${url}/api/states/${encodeURIComponent(entity)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
      const st = cur.ok ? (await cur.json()).state : "locked";
      service = st === "locked" ? "unlock" : "lock";
    } else if (domain === "cover") {
      const cur = await fetch(`${url}/api/states/${encodeURIComponent(entity)}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(8000) });
      const st = cur.ok ? (await cur.json()).state : "closed";
      service = st === "open" ? "close_cover" : "open_cover";
    } else {
      service = "toggle";
    }
    const r = await fetch(`${url}/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`, {
      method: "POST", headers, body: JSON.stringify({ entity_id: entity }), signal: AbortSignal.timeout(10000)
    });
    if (r.status === 401) throw new Error("HA refused the token");
    if (!r.ok) throw new Error(`HA ${domain}/${service} HTTP ${r.status}`);
  },

  // Set a light's brightness (0-100%). 0 turns it off, anything else uses light.turn_on so even an off
  // light comes back on at the chosen level.
  async setBrightness(entity, pct) {
    const url = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
    const token = secret("homeassistant.token");
    if (!url || !token) throw new Error("Home Assistant isn't set up");
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const service = clamped === 0 ? "turn_off" : "turn_on";
    const body = clamped === 0 ? { entity_id: entity } : { entity_id: entity, brightness: Math.round((clamped / 100) * 255) };
    const r = await fetch(`${url}/api/services/light/${service}`, {
      method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)
    });
    if (r.status === 401) throw new Error("HA refused the token");
    if (!r.ok) throw new Error(`HA light/${service} HTTP ${r.status}`);
  },

  // Bulk turn-off: one service call per domain (light.turn_off / switch.turn_off) with a list of entity ids,
  // which HA fans out server-side — much faster than N round-trips.
  async allOff(entities) {
    const url = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
    const token = secret("homeassistant.token");
    if (!url || !token) throw new Error("Home Assistant isn't set up");
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const byDomain = {};
    entities.forEach((e) => { const d = String(e).split(".")[0]; if (!byDomain[d]) byDomain[d] = []; byDomain[d].push(e); });
    await Promise.all(Object.entries(byDomain).map(async ([domain, ids]) => {
      if (domain !== "light" && domain !== "switch") return;   // locks + covers don't take "off"
      const r = await fetch(`${url}/api/services/${domain}/turn_off`, {
        method: "POST", headers, body: JSON.stringify({ entity_id: ids }), signal: AbortSignal.timeout(10000)
      });
      if (!r.ok) throw new Error(`HA ${domain}/turn_off HTTP ${r.status}`);
    }));
  }
});
