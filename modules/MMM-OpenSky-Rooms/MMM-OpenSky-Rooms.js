/* MMM-OpenSky-Rooms — a room-based control dashboard.
 *
 * Config (opensky.json → rooms):
 *   { "rooms": [ { "id": "kitchen", "name": "Kitchen", "color": "orange",   // color optional
 *                  "devices": ["light.kitchen_main", "light.kitchen_island"] }, … ],
 *     "names":    { "light.kitchen_main": "Main", … },     // per-entity label overrides
 *     "climate":  { "entity": "climate.main", "label": "Home" },
 *     "refreshSeconds": 10 }
 *
 * Notifications: ROOMS_INIT → server; ROOMS_STATE ← server;
 *                ROOMS_TOGGLE / ROOMS_BRIGHTNESS / ROOMS_ALL_OFF → server
 */
Module.register("MMM-OpenSky-Rooms", {
  defaults: { rooms: [], names: {}, climate: null, refreshSeconds: 10 },

  // palette cycled through rooms that don't set .color themselves
  _AUTO_COLORS: ["orange", "teal", "purple", "pink", "green", "blue", "yellow", "indigo", "emerald", "red"],

  start() {
    this.states = {};
    this.ready = false;
  },

  getStyles() { return ["MMM-OpenSky-Rooms.css"]; },

  notificationReceived(n) {
    if (n === "DOM_OBJECTS_CREATED") {
      this.sendSocketNotification("ROOMS_INIT", this.allEntities());
    }
  },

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
      // Full re-render on first batch; after that just paint updated rows so active drags survive.
      if (!this._rendered) { this._rendered = true; this.updateDom(0); }
      else this._applyStateUpdates(p.states);
    } else if (n === "ROOMS_ERROR" && p) {
      if (window.OpenSkyToast) window.OpenSkyToast(`Home Assistant: ${p.message || "unknown error"}`, "error");
    }
  },

  getDom() {
    const root = document.createElement("div");
    root.className = "rm-root";
    this._root = root;
    if (!this.ready) { root.innerHTML = `<div class="rm-loading">Loading…</div>`; return root; }
    const rooms = Array.isArray(this.config.rooms) ? this.config.rooms : [];
    root.appendChild(this._renderHero(rooms));
    const grid = document.createElement("div"); grid.className = "rm-grid";
    rooms.forEach((r, i) => grid.appendChild(this._renderRoom(r, i)));
    root.appendChild(grid);
    return root;
  },

  /* ---------------- Hero: climate + global counts ---------------- */
  _renderHero(rooms) {
    const el = document.createElement("section");
    el.className = "rm-hero";
    const climate = this.config.climate;
    el.innerHTML = `
      <div class="rm-hero-climate"></div>
      <div class="rm-hero-divider"></div>
      <div class="rm-hero-counts"></div>`;
    this._paintClimate(el.querySelector(".rm-hero-climate"), climate);
    this._paintCounts(el.querySelector(".rm-hero-counts"), rooms);
    return el;
  },

  _paintClimate(el, climate) {
    if (!climate || !climate.entity) {
      el.innerHTML = `<div class="rm-hero-climate-loading">No thermostat configured</div>`;
      return;
    }
    const st = this.states[climate.entity];
    if (!st) { el.innerHTML = `<div class="rm-hero-climate-loading">Loading…</div>`; return; }
    const a = st.attrs || {};
    const cur = Number(a.current_temperature);
    const set = Number(a.temperature || a.target_temp_high || a.target_temp_low);
    const mode = String(st.state || "off");
    const action = String(a.hvac_action || "").toLowerCase();
    const modeClass = action && action !== "off" ? action : (mode !== "off" && mode !== "unavailable" ? mode : "idle");
    el.innerHTML = `
      <div class="rm-hero-temp">${Number.isFinite(cur) ? Math.round(cur) : "–"}<span class="u">°</span></div>
      <div class="rm-hero-climate-sub">
        <span class="mode rm-mode-${this._esc(modeClass)}"><span class="dot"></span>${this._esc(this._modeLabel(mode, action))}</span>
        <span class="set">Set to <b>${Number.isFinite(set) ? Math.round(set) + "°" : "–"}</b>${mode && mode !== "off" ? " · " + this._esc(this._modeLabel(mode, "")) : ""}</span>
      </div>`;
  },

  _paintCounts(el, rooms) {
    let lightsOn = 0, switchesOn = 0, locks = 0, locksOpen = 0;
    (rooms || []).forEach((r) => (r.devices || []).forEach((e) => {
      const st = this.states[e] || {}; const d = e.split(".")[0];
      if (d === "light" && st.state === "on") lightsOn++;
      else if (d === "switch" && st.state === "on") switchesOn++;
      else if (d === "lock") { locks++; if (st.state !== "locked") locksOpen++; }
    }));
    const lockAlert = locksOpen > 0;
    el.innerHTML = `
      <div class="rm-count lights">
        <span class="ic">${this._icon("light")}</span>
        <div><div class="num">${lightsOn}</div><div class="cap">${lightsOn === 1 ? "Light on" : "Lights on"}</div></div>
      </div>
      <div class="rm-count switches">
        <span class="ic">${this._icon("switch")}</span>
        <div><div class="num">${switchesOn}</div><div class="cap">${switchesOn === 1 ? "Switch on" : "Switches on"}</div></div>
      </div>
      ${locks > 0 ? `
      <div class="rm-count locks${lockAlert ? " alert" : ""}">
        <span class="ic">${this._icon("lock")}</span>
        <div><div class="num">${locks - locksOpen} / ${locks}</div><div class="cap">${lockAlert ? "Unlocked" : "Locked"}</div></div>
      </div>` : ""}
      <button class="rm-hero-all-off" ${(lightsOn + switchesOn) === 0 ? "disabled" : ""}>All off</button>`;
    const btn = el.querySelector(".rm-hero-all-off");
    if (btn) btn.onclick = () => this._allOff(this._allControllable(rooms));
  },

  _allControllable(rooms) {
    const out = [];
    (rooms || []).forEach((r) => (r.devices || []).forEach((e) => {
      const d = e.split(".")[0];
      const st = this.states[e] || {};
      if ((d === "light" || d === "switch") && st.state === "on") out.push(e);
    }));
    return out;
  },

  /* ---------------- Room card ---------------- */
  _renderRoom(room, index) {
    const card = document.createElement("section");
    card.className = "rm-card";
    card.dataset.room = room.id || String(index);
    const color = this._roomColor(room, index);
    card.style.setProperty("--rc", color);

    const devices = (room.devices || []).map((e) => ({ entity: e, domain: e.split(".")[0] }));
    const groups = this._groupDevices(devices);
    const onCount = devices.filter((d) => (this.states[d.entity] || {}).state === "on").length;

    const head = document.createElement("header");
    head.className = "rm-head";
    head.innerHTML = `
      <div class="rm-head-left">
        <h3>${this._esc(room.name || room.id || "Room")}</h3>
        <span class="count">${onCount > 0 ? `<b>${onCount}</b> on` : "All off"}</span>
      </div>
      <button class="alloff" ${onCount === 0 ? "disabled" : ""}>All off</button>`;
    head.querySelector(".alloff").onclick = (e) => {
      e.stopPropagation();
      this._allOff(devices.filter((d) => (d.domain === "light" || d.domain === "switch") && (this.states[d.entity] || {}).state === "on").map((d) => d.entity));
    };
    card.appendChild(head);

    const SECTIONS = [
      { key: "lock", label: "Door", domains: ["lock"] },
      { key: "cover", label: "Covers", domains: ["cover"] },
      { key: "light", label: "Lights", domains: ["light"] },
      { key: "switch", label: "Switches", domains: ["switch"] }
    ];
    const showHeaders = groups.types.size > 1;
    SECTIONS.forEach((sec) => {
      const list = sec.domains.flatMap((d) => groups.byDomain.get(d) || []);
      if (!list.length) return;
      const section = document.createElement("div"); section.className = "rm-section";
      if (showHeaders) {
        const h = document.createElement("div"); h.className = "rm-section-head";
        h.innerHTML = `${this._iconSvg(sec.key, "sc-ic")} ${this._esc(sec.label)}`;
        section.appendChild(h);
      }
      list.forEach(({ entity, domain }) => section.appendChild(this._renderDevice(entity, domain)));
      card.appendChild(section);
    });
    return card;
  },

  _groupDevices(devices) {
    const byDomain = new Map();
    const types = new Set();
    devices.forEach((d) => {
      const key = ["light", "switch", "lock", "cover"].includes(d.domain) ? d.domain : "switch";
      if (!byDomain.has(key)) byDomain.set(key, []);
      byDomain.get(key).push(d);
      types.add(key);
    });
    return { byDomain, types };
  },

  _renderDevice(entity, domain) {
    const row = document.createElement("div");
    row.className = `rm-dev rm-dev-${domain}`;
    row.dataset.entity = entity;

    const st = this.states[entity] || {};
    const unavail = st.state === "unavailable" || st.state === "unknown";
    if (unavail) row.classList.add("unavail");

    row.innerHTML = `
      <span class="dic">${this._icon(domain)}</span>
      <div class="dtxt">
        <div class="dname">${this._esc(this._nameFor(entity))}</div>
        <div class="dmeta"></div>
      </div>
      <div></div>
      <span class="rm-toggle"></span>`;

    const dmeta = row.querySelector(".dmeta");
    this._paintRow(row, entity, domain);
    this._wireRow(row, entity, domain);

    // Light brightness bar — rendered when on, kept in DOM (hidden) otherwise so toggling doesn't reflow
    if (domain === "light") {
      const ctl = document.createElement("div"); ctl.className = "dctl";
      ctl.innerHTML = `
        <div class="dbar">
          <div class="dbar-track"></div>
          <div class="dbar-fill"></div>
          <div class="dbar-thumb"></div>
        </div>`;
      row.appendChild(ctl);
      this._wireBrightness(row, entity);
      this._paintBrightness(row, entity);
    }
    void dmeta;
    return row;
  },

  /* ---------------- Interaction ---------------- */
  _wireRow(row, entity, domain) {
    // Tap the row body (not the slider) → toggle. The slider has its own pointerdown that stops propagation.
    row.addEventListener("click", (e) => {
      if (e.target.closest(".dbar")) return;
      if (row.classList.contains("unavail")) return;
      this._toggleEntity(entity, domain);
    });
  },

  _wireBrightness(row, entity) {
    const bar = row.querySelector(".dbar");
    let dragging = false;
    const pctFromEvent = (ev) => {
      const r = bar.getBoundingClientRect();
      const x = Math.max(r.left, Math.min(r.right, ev.clientX));
      return Math.round(((x - r.left) / r.width) * 100);
    };
    const sendSoon = (pct) => {
      if (this._brTimer) clearTimeout(this._brTimer);
      this._brTimer = setTimeout(() => this.sendSocketNotification("ROOMS_BRIGHTNESS", { entity, brightnessPct: pct }), 80);
    };
    bar.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      if (row.classList.contains("unavail")) return;
      dragging = true;
      bar.setPointerCapture(e.pointerId);
      const pct = pctFromEvent(e);
      this._setOptimisticBrightness(entity, pct);
      this._paintBrightness(row, entity);
      sendSoon(pct);
    });
    bar.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const pct = pctFromEvent(e);
      this._setOptimisticBrightness(entity, pct);
      this._paintBrightness(row, entity);
      sendSoon(pct);
    });
    const end = (e) => {
      if (!dragging) return;
      dragging = false;
      try { bar.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
      const pct = pctFromEvent(e);
      this.sendSocketNotification("ROOMS_BRIGHTNESS", { entity, brightnessPct: pct });
    };
    bar.addEventListener("pointerup", end);
    bar.addEventListener("pointercancel", end);
  },

  _setOptimisticBrightness(entity, pct) {
    const st = this.states[entity] || { state: "off", attrs: {} };
    const attrs = { ...(st.attrs || {}), brightness: Math.round((pct / 100) * 255) };
    this.states[entity] = { ...st, state: pct > 0 ? "on" : "off", attrs };
  },

  _toggleEntity(entity, domain) {
    const prev = this.states[entity] || { state: "off", attrs: {} };
    const nextState = this._predictedToggle(prev.state);
    this.states[entity] = { ...prev, state: nextState };
    this._paintAfterChange(entity, domain);
    this.sendSocketNotification("ROOMS_TOGGLE", { entity });
  },

  _predictedToggle(s) {
    if (s === "on") return "off"; if (s === "off") return "on";
    if (s === "locked") return "unlocked"; if (s === "unlocked") return "locked";
    if (s === "open") return "closed"; if (s === "closed") return "open";
    return s;
  },

  _allOff(entities) {
    if (!entities || !entities.length) return;
    entities.forEach((e) => {
      const prev = this.states[e] || { state: "on", attrs: {} };
      this.states[e] = { ...prev, state: "off" };
    });
    this.sendSocketNotification("ROOMS_ALL_OFF", { entities });
    entities.forEach((e) => this._paintAfterChange(e, e.split(".")[0]));
  },

  /* ---------------- Paint helpers ---------------- */
  _applyStateUpdates(statesPatch) {
    if (!this._root) return;
    Object.keys(statesPatch || {}).forEach((entity) => {
      const row = this._root.querySelector(`.rm-dev[data-entity="${CSS.escape(entity)}"]`);
      if (row) {
        this._paintRow(row, entity, entity.split(".")[0]);
        if (entity.startsWith("light.")) this._paintBrightness(row, entity);
      }
    });
    // Climate + counts re-paint cheaply
    const hero = this._root.querySelector(".rm-hero");
    if (hero) {
      this._paintClimate(hero.querySelector(".rm-hero-climate"), this.config.climate);
      this._paintCounts(hero.querySelector(".rm-hero-counts"), this.config.rooms || []);
    }
    // Per-card headers (on count + All off disable)
    (this.config.rooms || []).forEach((room, i) => this._paintRoomHeader(room, i));
  },

  _paintAfterChange(entity, domain) {
    if (!this._root) return;
    const row = this._root.querySelector(`.rm-dev[data-entity="${CSS.escape(entity)}"]`);
    if (row) {
      this._paintRow(row, entity, domain);
      if (domain === "light") this._paintBrightness(row, entity);
    }
    const hero = this._root.querySelector(".rm-hero");
    if (hero) this._paintCounts(hero.querySelector(".rm-hero-counts"), this.config.rooms || []);
    (this.config.rooms || []).forEach((room, i) => this._paintRoomHeader(room, i));
  },

  _paintRow(row, entity, domain) {
    const st = this.states[entity] || {};
    const state = String(st.state || "unknown");
    const unavail = state === "unavailable" || state === "unknown";
    row.classList.toggle("unavail", unavail);
    const active = (domain === "lock") ? (state === "locked") : (state === "on" || state === "open");
    const alert = (domain === "lock") && state === "unlocked";
    row.classList.toggle("on", domain !== "lock" && active);
    row.classList.toggle("locked", domain === "lock" && active);
    row.classList.toggle("alert", alert);
    const meta = row.querySelector(".dmeta");
    if (meta) meta.textContent = this._metaLabel(domain, st);
  },

  _paintBrightness(row, entity) {
    const ctl = row.querySelector(".dctl");
    if (!ctl) return;
    const st = this.states[entity] || {};
    const on = st.state === "on";
    ctl.style.display = on ? "" : "none";
    if (!on) return;
    const b = Number((st.attrs || {}).brightness);
    const pct = Number.isFinite(b) ? Math.round((b / 255) * 100) : 100;
    const fill = ctl.querySelector(".dbar-fill");
    const thumb = ctl.querySelector(".dbar-thumb");
    if (fill) fill.style.width = `${pct}%`;
    if (thumb) thumb.style.left = `${pct}%`;
  },

  _paintRoomHeader(room, index) {
    if (!this._root) return;
    const card = this._root.querySelector(`.rm-card[data-room="${CSS.escape(room.id || String(index))}"]`);
    if (!card) return;
    const devices = (room.devices || []).map((e) => ({ entity: e, domain: e.split(".")[0] }));
    const onCount = devices.filter((d) => (this.states[d.entity] || {}).state === "on").length;
    const count = card.querySelector(".rm-head .count");
    if (count) count.innerHTML = onCount > 0 ? `<b>${onCount}</b> on` : "All off";
    const allOff = card.querySelector(".rm-head .alloff");
    if (allOff) allOff.disabled = onCount === 0;
  },

  /* ---------------- Formatting + icons ---------------- */
  _metaLabel(domain, st) {
    const state = String(st.state || "unknown");
    if (state === "unavailable" || state === "unknown") return "—";
    if (domain === "light") {
      if (state !== "on") return "Off";
      const b = Number((st.attrs || {}).brightness);
      if (Number.isFinite(b)) return `On · ${Math.round((b / 255) * 100)}%`;
      return "On";
    }
    if (domain === "switch") return state === "on" ? "On" : "Off";
    if (domain === "lock") return state === "locked" ? "Locked" : state === "unlocked" ? "Unlocked" : state;
    if (domain === "cover") return state === "open" ? "Open" : state === "closed" ? "Closed" : state;
    return state;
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
    return String(mode || "Idle");
  },

  _roomColor(room, index) {
    const EC = window.OpenSkyEventColors;
    const explicit = room.color;
    if (explicit) {
      if (EC && EC.PALETTE && EC.PALETTE[explicit]) return EC.PALETTE[explicit][1];
      if (/^#/.test(explicit)) return explicit;
    }
    const name = this._AUTO_COLORS[index % this._AUTO_COLORS.length];
    return (EC && EC.PALETTE && EC.PALETTE[name]) ? EC.PALETTE[name][1] : "#9ca3af";
  },

  _icon(key) {
    return this._iconSvg(key, "");
  },

  _iconSvg(key, extraClass) {
    const paths = {
      light: '<path d="M9 18h6M10 21h4"/><path d="M12 3a6 6 0 0 0-4 10.5c.8.8 1 1.5 1 2.5h6c0-1 .2-1.7 1-2.5A6 6 0 0 0 12 3z"/>',
      lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
      switch: '<rect x="4" y="9" width="16" height="6" rx="3"/><circle cx="8" cy="12" r="2"/>',
      cover: '<path d="M3 4h18M5 4v13M19 4v13M5 8h14M5 12h14M5 16h14M12 17v4"/>'
    };
    const p = paths[key] || '<circle cx="12" cy="12" r="4"/>';
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="${extraClass}">${p}</svg>`;
  },

  _nameFor(entity) { return (this.config.names && this.config.names[entity]) || this._friendlyEntity(entity); },
  _friendlyEntity(entity) { const n = String(entity || "").split(".")[1] || entity || ""; return n.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()); },
  _esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`); }
});
