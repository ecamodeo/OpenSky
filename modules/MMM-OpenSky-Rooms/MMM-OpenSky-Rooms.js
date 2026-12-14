/* MMM-OpenSky-Rooms — a room-based control dashboard. Each configured room is a card listing its
 * devices (lights, locks, switches); tapping toggles the state. A climate card at the top shows the
 * thermostat's current temp, setpoint, and HVAC mode.
 *
 * Config (opensky.json → rooms):
 *   { "rooms": [ { "id": "kitchen", "name": "Kitchen",
 *                  "devices": ["light.kitchen_main", "light.kitchen_island"] }, … ],
 *     "names":    { "light.kitchen_main": "Main", … },     // per-entity label overrides
 *     "climate":  { "entity": "climate.main", "label": "Home" },
 *     "refreshSeconds": 10 }                                // how often to poll HA for state
 *
 * Secrets: homeassistant.url + homeassistant.token (same as presence, lists, cameras).
 * Notifications: ROOMS_INIT → server; ROOMS_STATE ← server; ROOMS_TOGGLE → server.
 */
Module.register("MMM-OpenSky-Rooms", {
  defaults: {
    rooms: [],
    names: {},
    climate: null,
    refreshSeconds: 10
  },

  start() {
    this.states = {};   // entity_id → { state, attrs, lastChanged }
    this.ready = false;
  },

  getStyles() { return ["MMM-OpenSky-Rooms.css"]; },

  notificationReceived(n) {
    if (n === "DOM_OBJECTS_CREATED") {
      this.sendSocketNotification("ROOMS_INIT", this.allEntities());
    }
  },

  // Flattened list of every HA entity this page needs to poll (room devices + climate entity)
  allEntities() {
    const all = new Set();
    (this.config.rooms || []).forEach((r) => (r.devices || []).forEach((e) => all.add(e)));
    if (this.config.climate && this.config.climate.entity) all.add(this.config.climate.entity);
    return { entities: [...all], refreshSeconds: this.config.refreshSeconds || 10 };
  },

  socketNotificationReceived(n, p) {
    if (n === "ROOMS_STATE" && p && p.states) {
      Object.assign(this.states, p.states);
      this.ready = true;
      this.updateDom(0);
    } else if (n === "ROOMS_ERROR" && p) {
      if (window.OpenSkyToast) window.OpenSkyToast(`Home Assistant: ${p.message || "unknown error"}`, "error");
    }
  },

  // Fire-and-forget: optimistic — flip the clicked row immediately, let the next ROOMS_STATE correct it
  // if the server refused the toggle. Direct DOM mutation avoids waiting for MM's getDom-and-diff cycle.
  toggleEntity(entityId, buttonEl) {
    const prev = this.states[entityId] || { state: "off", attrs: {} };
    const next = this.predictedToggle(prev.state);
    this.states[entityId] = { ...prev, state: next };
    if (buttonEl) this._paintDevice(buttonEl, entityId.split(".")[0], next);
    // Also update the "N on" badge in the room header so the count stays honest
    const roomCard = buttonEl && buttonEl.closest(".rm-room");
    if (roomCard) this._refreshRoomBadge(roomCard);
    this.sendSocketNotification("ROOMS_TOGGLE", { entity: entityId });
  },

  _paintDevice(row, domain, state) {
    const active = (domain === "lock") ? (state === "locked") : (state === "on" || state === "open");
    row.classList.toggle("is-active", active);
    const stateEl = row.querySelector(".rm-device-state");
    if (stateEl) stateEl.textContent = this._stateLabel(domain, state);
  },

  _refreshRoomBadge(roomCard) {
    const header = roomCard.querySelector(".rm-room-head");
    const rows = roomCard.querySelectorAll(".rm-device.rm-dev-light.is-active, .rm-device.rm-dev-switch.is-active");
    const existing = header.querySelector(".rm-room-badge");
    if (rows.length > 0) {
      const text = `${rows.length} on`;
      if (existing) existing.textContent = text;
      else { const b = document.createElement("span"); b.className = "rm-room-badge"; b.textContent = text; header.appendChild(b); }
    } else if (existing) { existing.remove(); }
  },

  predictedToggle(s) {
    if (s === "on") return "off";
    if (s === "off") return "on";
    if (s === "locked") return "unlocked";
    if (s === "unlocked") return "locked";
    if (s === "open") return "closed";
    if (s === "closed") return "open";
    return s;
  },

  getDom() {
    const root = document.createElement("div");
    root.className = "rm-root";
    const rooms = Array.isArray(this.config.rooms) ? this.config.rooms : [];
    const climate = this.config.climate;
    root.innerHTML = `
      ${climate && climate.entity ? `<section class="rm-card rm-climate" aria-label="Thermostat"></section>` : ""}
      <div class="rm-grid"></div>
    `;
    if (climate && climate.entity) this.renderClimate(root.querySelector(".rm-climate"), climate);
    const grid = root.querySelector(".rm-grid");
    rooms.forEach((r) => grid.appendChild(this.renderRoom(r)));
    return root;
  },

  renderClimate(el, climate) {
    const st = this.states[climate.entity];
    const name = this._esc(climate.label || this._friendlyEntity(climate.entity));
    if (!st) {
      el.innerHTML = `<div class="rm-climate-head">${name}</div><div class="rm-climate-loading">Loading…</div>`;
      return;
    }
    const a = st.attrs || {};
    const cur = Number(a.current_temperature);
    const set = Number(a.temperature || a.target_temp_high || a.target_temp_low);
    const mode = String(st.state || "off");
    const action = String(a.hvac_action || "").toLowerCase();
    const modeClass = action && action !== "off" ? action : (mode !== "off" && mode !== "unavailable" ? mode : "idle");
    el.innerHTML = `
      <div class="rm-climate-head">${name}</div>
      <div class="rm-climate-row">
        <div class="rm-climate-cur">
          <span class="rm-climate-cur-val">${Number.isFinite(cur) ? Math.round(cur) : "–"}</span>
          <span class="rm-climate-cur-u">°</span>
          <span class="rm-climate-cur-lbl">now</span>
        </div>
        <div class="rm-climate-mode rm-mode-${this._esc(modeClass)}">
          <span class="rm-climate-mode-ic"></span>
          <span class="rm-climate-mode-lbl">${this._esc(this._modeLabel(mode, action))}</span>
        </div>
        <div class="rm-climate-set">
          <span class="rm-climate-set-val">${Number.isFinite(set) ? Math.round(set) : "–"}</span>
          <span class="rm-climate-set-u">°</span>
          <span class="rm-climate-set-lbl">set</span>
        </div>
      </div>`;
  },

  _modeLabel(mode, action) {
    if (action === "heating") return "Heating";
    if (action === "cooling") return "Cooling";
    if (action === "fan") return "Fan";
    if (action === "drying") return "Drying";
    if (action === "idle") return "Idle";
    if (mode === "heat") return "Heat";
    if (mode === "cool") return "Cool";
    if (mode === "auto" || mode === "heat_cool") return "Auto";
    if (mode === "off") return "Off";
    return String(mode);
  },

  renderRoom(room) {
    const card = document.createElement("section");
    card.className = "rm-card rm-room";
    const header = document.createElement("header");
    header.className = "rm-room-head";
    const title = document.createElement("div");
    title.className = "rm-room-name";
    title.textContent = room.name || room.id || "Room";
    header.appendChild(title);
    const onCount = (room.devices || []).filter((e) => (this.states[e] || {}).state === "on").length;
    if (onCount > 0) {
      const badge = document.createElement("span");
      badge.className = "rm-room-badge";
      badge.textContent = `${onCount} on`;
      header.appendChild(badge);
    }
    card.appendChild(header);

    const list = document.createElement("div");
    list.className = "rm-devices";
    (room.devices || []).forEach((entity) => list.appendChild(this.renderDevice(entity)));
    card.appendChild(list);
    return card;
  },

  renderDevice(entity) {
    const st = this.states[entity] || {};
    const domain = entity.split(".")[0];
    const row = document.createElement("button");
    row.className = `rm-device rm-dev-${domain}`;
    row.setAttribute("aria-label", this._friendlyEntity(entity));
    const state = String(st.state || "unknown");
    // "Active" = the state users think of as "on/safe": lights on, switches on, lock locked, cover open
    const active = (domain === "lock") ? (state === "locked") : (state === "on" || state === "open");
    if (active) row.classList.add("is-active");
    const label = document.createElement("div");
    label.className = "rm-device-label";
    label.textContent = this._nameFor(entity);
    const stateEl = document.createElement("div");
    stateEl.className = "rm-device-state";
    stateEl.textContent = this._stateLabel(domain, state);
    row.appendChild(this._deviceIcon(domain));
    row.appendChild(label);
    row.appendChild(stateEl);
    // Tap → toggle. Long-press on a dimmable light → brightness sheet. Other domains just toggle.
    if (domain === "light") {
      let timer = null, moved = false;
      row.addEventListener("pointerdown", (e) => {
        moved = false;
        timer = setTimeout(() => { timer = null; this.openBrightness(entity); }, 500);
        row.classList.add("is-pressing");
      });
      const cancelPress = () => { if (timer) { clearTimeout(timer); timer = null; } row.classList.remove("is-pressing"); };
      row.addEventListener("pointermove", (e) => { if (Math.abs(e.movementX) + Math.abs(e.movementY) > 2) moved = true; });
      row.addEventListener("pointerup", () => { if (timer && !moved) { cancelPress(); this.toggleEntity(entity, row); } else cancelPress(); });
      row.addEventListener("pointerleave", cancelPress);
      row.addEventListener("pointercancel", cancelPress);
    } else {
      row.onclick = () => this.toggleEntity(entity, row);
    }
    return row;
  },

  // Bottom-sheet overlay with a single big slider. Drags are debounced to 60 Hz-ish; final release sends
  // a last value so the light settles at the exact level the user picked.
  openBrightness(entity) {
    if (this.brightnessSheet) return;
    const st = this.states[entity] || {};
    const attrs = st.attrs || {};
    const cur = Number.isFinite(Number(attrs.brightness)) ? Math.round((Number(attrs.brightness) / 255) * 100) : (st.state === "on" ? 100 : 0);
    const overlay = document.createElement("div");
    overlay.className = "rm-bright-overlay";
    overlay.innerHTML = `
      <div class="rm-bright-sheet" role="dialog" aria-label="Brightness">
        <div class="rm-bright-head">
          <span class="rm-bright-name"></span>
          <span class="rm-bright-val">${cur}%</span>
        </div>
        <input class="rm-bright-slider" type="range" min="0" max="100" value="${cur}" aria-label="Brightness percent">
      </div>`;
    overlay.querySelector(".rm-bright-name").textContent = this._nameFor(entity);
    const close = () => { overlay.remove(); this.brightnessSheet = null; if (this._brTimer) { clearTimeout(this._brTimer); this._brTimer = null; } };
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
    const slider = overlay.querySelector(".rm-bright-slider");
    const valEl = overlay.querySelector(".rm-bright-val");
    const send = (pct) => this.sendSocketNotification("ROOMS_BRIGHTNESS", { entity, brightnessPct: pct });
    slider.addEventListener("input", () => {
      const pct = Number(slider.value);
      valEl.textContent = `${pct}%`;
      if (this._brTimer) clearTimeout(this._brTimer);
      this._brTimer = setTimeout(() => send(pct), 60);
    });
    slider.addEventListener("change", () => send(Number(slider.value)));   // final value on release
    document.body.appendChild(overlay);
    this.brightnessSheet = overlay;
  },

  _stateLabel(domain, state) {
    if (domain === "light" || domain === "switch") return state === "on" ? "On" : state === "off" ? "Off" : state;
    if (domain === "lock") return state === "locked" ? "Locked" : state === "unlocked" ? "Unlocked" : state;
    if (domain === "cover") return state === "open" ? "Open" : state === "closed" ? "Closed" : state;
    return state === "unavailable" || state === "unknown" ? "—" : state;
  },

  _deviceIcon(domain) {
    const svg = (paths) => {
      const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("fill", "none");
      s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "2.2");
      s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round");
      s.innerHTML = paths; return s;
    };
    const wrap = document.createElement("span"); wrap.className = "rm-device-ic";
    if (domain === "light") wrap.appendChild(svg('<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-4 10.5c.8.8 1 1.5 1 2.5h6c0-1 .2-1.7 1-2.5A6 6 0 0 0 12 3z"/>'));
    else if (domain === "lock") wrap.appendChild(svg('<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'));
    else if (domain === "switch") wrap.appendChild(svg('<rect x="4" y="9" width="16" height="6" rx="3"/><circle cx="8" cy="12" r="2"/>'));
    else if (domain === "cover") wrap.appendChild(svg('<path d="M3 4h18M5 4v13M19 4v13M5 8h14M5 12h14M5 16h14M12 17v4"/>'));
    else wrap.appendChild(svg('<circle cx="12" cy="12" r="4"/>'));
    return wrap;
  },

  _nameFor(entity) {
    return (this.config.names && this.config.names[entity]) || this._friendlyEntity(entity);
  },

  _friendlyEntity(entity) {
    const n = String(entity || "").split(".")[1] || entity || "";
    return n.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  },

  _esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`); }
});
