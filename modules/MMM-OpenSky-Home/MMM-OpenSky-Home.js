/* MMM-OpenSky-Home
 * The Home page: the week ahead (left), the family's lists and a photo card (right).
 *
 * Calendar card: today + the next 6 days as tiles, plus a "Next Week" tile.
 *   - events: any calendar source that broadcasts CALENDAR_EVENTS (MagicMirror's standard)
 *   - colors: window.OpenSkyEventColors (calendar.colors in opensky.json)
 *   - tap an event → CALENDAR_EVENT_CLICKED, a day → CALENDAR_DAY_CLICKED, "Add Event" → CALENDAR_ADD_EVENT
 *     (the event editor module answers these; "Add Event" only shows when one is installed)
 *   - daily high + icon from the header's shared forecast (OPENSKY_WEATHER)
 *   - curbside pickup icons next to the "N events" counter (pickup in opensky.json, lib/client/pickup.js)
 * Lists card: whatever list providers broadcast as OPENSKY_LISTS { source, lists: [{ id, title, color, items, loaded, error }] }
 *   (an item with done: true is shown checked — e.g. while its Undo is offered).
 *   "Add item" → OPENSKY_LIST_ADD {source, listId}; circle → OPENSKY_LIST_CHECK {source, listId, item, el};
 *   text → OPENSKY_LIST_EDIT {source, listId, item}. No lists → the photo card takes the whole right side.
 * Photo card: a folder / USB stick (default) or Immich, via the node helper (/opensky-photo/<id>).
 *   Crossfades every photos.intervalSeconds, tap = next, pauses while another page is shown.
 */
Module.register("MMM-OpenSky-Home", {
  defaults: {
    listsPage: null,
    calendarAlertAfter: 2 * 60 * 1000,   // show "<calendar> isn't loading" after this long             // MMM-pages index of the Lists page ("See all"); null = no button
    canAddEvents: false,         // true when an event editor module is installed
    maxEventsPerDay: 4,
    eventColors: null,           // calendar.colors from opensky.json
    photos: { enabled: true, provider: "folder", folder: null, usb: true, url: null, intervalSeconds: 30 },
    homeLists: [],               // names of lists to show on Home; empty = show all (see opensky.json lists.lists[].home)
    presence: null,              // { members: [{name, entity}], refreshSeconds } — Life360 / HA person state strip above calendar
    pickup: null                 // resolved pickup schedule (see lib/client/pickup.js); null = no icons
  },

  getStyles() { return ["modules/opensky-lib/client/list-columns.css", "MMM-OpenSky-Home.css"]; },
  getScripts() { return ["modules/opensky-lib/client/opensky-client.js", "modules/opensky-lib/client/pickup.js"]; },

  start() {
    this.pools = new Map();      // sender identifier → events
    this.lists = new Map();      // list provider → lists
    this.weekOffset = 0;
    this.forecast = {};          // "YYYY-MM-DD" → { high, id }
    this.lastDay = new Date().toDateString();
    setInterval(() => {          // midnight: back to this week
      const today = new Date().toDateString();
      if (today !== this.lastDay) { this.lastDay = today; this.weekOffset = 0; this.render(); }
      else if (this.overCount() !== this.drawnOver) this.renderCalendar();   // an event just ended: make room for the next
    }, 60 * 1000);
  },

  locale() { return (typeof config !== "undefined" && config.locale) || "en-US"; },

  suspend() {
    clearInterval(this.photoTimer); this.photoTimer = null;
    if (this.photoPreview) { this.photoPreview.remove(); this.photoPreview = null; }
    if (this.photoPreviewTimer) { clearTimeout(this.photoPreviewTimer); this.photoPreviewTimer = null; }
    if (this.camOverlay) {
      const img = this.camOverlay.querySelector("img"); if (img) img.src = "";
      this.camOverlay.remove(); this.camOverlay = null;
    }
    if (this.camOverlayTimer) { clearTimeout(this.camOverlayTimer); this.camOverlayTimer = null; }
    if (this.presenceTimer) { clearInterval(this.presenceTimer); this.presenceTimer = null; }
  },
  resume() { this.startPhotos(); this.startPresence(); this.sendNotification("OPENSKY_LISTS_REFRESH"); this.render(); },

  notificationReceived(n, payload, sender) {
    // a calendar that keeps failing (wrong link, expired password…) gets a small notice — after 2 minutes, so a
    // Wi-Fi blip at start-up doesn't flash one
    if (n === "OPENSKY_CALENDAR_STATUS" && payload && typeof payload === "object") {
      this.calProblems = this.calProblems || {};
      const now = Date.now();
      for (const [name, st] of Object.entries(payload)) {
        if (st === "ok") delete this.calProblems[name];
        else if (!this.calProblems[name]) this.calProblems[name] = { since: now, message: String(st) };
        else this.calProblems[name].message = String(st);
      }
      this.renderCalAlert();
      clearTimeout(this._alertTimer);
      if (Object.keys(this.calProblems).length) this._alertTimer = setTimeout(() => this.renderCalAlert(), this.config.calendarAlertAfter + 1000);
      return;
    }
    if (n === "OPENSKY_PICKUP_EVENTS" && Array.isArray(payload)) {
      const key = JSON.stringify(payload);
      if (key !== this._pickupKey) { this._pickupKey = key; this.pickupEvents = payload; this.renderCalendar(); }
      return;
    }
    if (n === "CALENDAR_EVENTS" && Array.isArray(payload) && sender) {
      this.pools.set(sender.identifier, payload);
      this.renderCalendar();
    } else if (n === "OPENSKY_WEATHER" && payload) {
      this.forecast = payload.daily || {};
      this.renderCalendar();
    } else if (n === "OPENSKY_LISTS" && payload && payload.source) {
      this.lists.set(payload.source, Array.isArray(payload.lists) ? payload.lists : []);
      this.renderLists();
    } else if (n === "DOM_OBJECTS_CREATED") {
      if (window.OpenSkyEventColors) window.OpenSkyEventColors.configure(this.config.eventColors);
      this.render();
      this.startPhotos();
      this.startPresence();
      this.sendNotification("OPENSKY_LISTS_REFRESH");
    } else if (n === "OPENSKY_IDLE_RESET") {
      if (this.weekOffset !== 0) { this.weekOffset = 0; this.renderCalendar(); }
    } else if (n === "PAGE_CHANGED") {
      setTimeout(() => this.fitTitles(), 150);   // sizes are only measurable while the page is visible
    }
  },

  // Cut-off event names get a second line, but only while every pill (and "+N more") still fits
  fitTitles() {
    if (!this.root || !window.OpenSkyFit) return;
    this.root.querySelectorAll(".hd-day:not(.hd-nextweek)").forEach((tile) => {
      const pills = [...tile.querySelectorAll(".hd-event")];
      pills.forEach((p) => p.classList.remove("mf-two"));
      if (!pills.length || tile.getBoundingClientRect().height === 0) return;
      const inner = () => tile.getBoundingClientRect().bottom - parseFloat(getComputedStyle(tile).paddingBottom);
      const fits = () => { const last = tile.querySelector(".hd-day-events").lastElementChild; return last.getBoundingClientRect().bottom <= inner() + 0.5; };
      window.OpenSkyFit.grow(pills, ".hd-event-title", fits);
    });
  },

  getDom() {
    const root = document.createElement("div");
    root.className = "hd-root";
    const presenceCfg = this.config.presence;
    root.innerHTML = `
      ${presenceCfg && Array.isArray(presenceCfg.members) && presenceCfg.members.length ? `<div class="hd-presence" aria-label="Who's where"></div>` : ""}
      <section class="hd-card hd-calendar">
        <header class="hd-card-head">
          <span class="hd-card-label">${this.icon("calendar")} Calendar</span>
          <span class="hd-week-range"></span>
          <button class="hd-cal-alert" hidden></button>
          <span class="hd-nav">
            ${this.config.canAddEvents ? `<button class="hd-nav-btn hd-add">${this.icon("plus")} Add Event</button>` : ""}
            <button class="hd-nav-btn hd-prev" aria-label="Previous week">${this.icon("left")}</button>
            <button class="hd-nav-btn hd-today">Today</button>
            <button class="hd-nav-btn hd-next" aria-label="Next week">${this.icon("right")}</button>
          </span>
        </header>
        <div class="hd-week"></div>
      </section>
      <div class="hd-right">
        <section class="hd-card hd-lists" hidden>
          ${Number.isInteger(this.config.listsPage) ? `<button class="hd-see-all hd-see-all-float" aria-label="See all lists">${this.icon("right")}</button>` : ""}
          <div class="hd-list-columns"></div>
        </section>
        ${this.photosOn() ? `<section class="hd-photo" aria-label="Family photos">
          <div class="hd-photo-empty">${this.icon("image")}<span class="hd-photo-msg">Photos will appear here</span></div>
        </section>` : ""}
      </div>`;
    root.querySelector(".hd-prev").onclick = () => { this.weekOffset--; this.renderCalendar(); };
    root.querySelector(".hd-next").onclick = () => { this.weekOffset++; this.renderCalendar(); };
    root.querySelector(".hd-today").onclick = () => { this.weekOffset = 0; this.renderCalendar(); };
    const add = root.querySelector(".hd-add");
    if (add) add.onclick = () => this.sendNotification("CALENDAR_ADD_EVENT", { date: new Date() });
    const seeAll = root.querySelector(".hd-see-all");
    if (seeAll) seeAll.onclick = () => this.sendNotification("PAGE_CHANGED", this.config.listsPage);
    const photo = root.querySelector(".hd-photo");
    if (photo) photo.onclick = () => this.openPhotoPreview();   // tap = full-screen preview; slideshow pauses while open
    this.root = root;
    setTimeout(() => this.render(), 0);
    return root;
  },

  render() { this.renderCalendar(); this.renderLists(); },

  /* ======================= photos ======================= */
  photosOn() { return !!(this.config.photos && this.config.photos.enabled !== false); },

  startPhotos(restart = false) {
    if (!this.photosOn()) return;
    if (!this.photoInit) {
      this.photoInit = true;
      const p = this.config.photos;
      this.sendSocketNotification("PHOTO_INIT", { provider: p.provider, folder: p.folder, usb: p.usb, url: p.url, immich: p.immich });
    }
    if (this.photoTimer && !restart) return;
    clearInterval(this.photoTimer);
    if (!restart) this.nextPhoto();
    this.photoTimer = setInterval(() => this.nextPhoto(), Math.max(5, this.config.photos.intervalSeconds || 30) * 1000);
  },

  nextPhoto() {
    if (this.photoPending && Date.now() - this.photoPending < 20000) return;   // one request at a time
    this.photoPending = Date.now();
    this.sendSocketNotification("PHOTO_NEXT");
  },

  socketNotificationReceived(n, p) {
    if (n === "PHOTO") this.showPhoto(p);
    else if (n === "PHOTO_ERROR") {
      this.photoPending = 0;
      const msg = this.root && this.root.querySelector(".hd-photo-msg");
      if (msg && p && p.message) msg.textContent = p.message;   // e.g. "Add photos to ~/Pictures …"
    } else if (n === "PHOTO_SENT" && this._pendingSend) {
      const { who, btn } = this._pendingSend;
      btn.classList.add("is-sent");
      btn.innerHTML = "";
      const check = document.createElement("b"); check.textContent = "✓";
      const label = document.createElement("span"); label.textContent = `Sent to ${who.name}`;
      btn.appendChild(check); btn.appendChild(label);
      this._pendingSend = null;
    } else if (n === "PHOTO_SEND_ERROR" && this._pendingSend) {
      this._pendingSend.btn.disabled = false;
      if (window.OpenSkyToast) window.OpenSkyToast(`Couldn't send: ${(p && p.message) || "unknown error"}`, "error");
      this._pendingSend = null;
    } else if (n === "PRESENCE" && p && Array.isArray(p.members)) {
      this.presence = p.members; this.renderPresence();
    }
  },

  // Poll HA for the configured presence members (person.* / device_tracker.* via the node helper) and
  // refresh the top-of-Home strip. Interval runs from startPresence() and is torn down by suspend().
  startPresence() {
    const cfg = this.config.presence;
    if (!cfg || !Array.isArray(cfg.members) || !cfg.members.length) return;
    clearInterval(this.presenceTimer);
    // Normalize before sending: pass through name, entity (primary, person.* preferred), and optional
    // life360Entity (device_tracker.* for moving/Driving detection).
    const normalized = cfg.members.map((m) => ({ name: m.name, entity: m.entity, life360Entity: m.life360Entity || null }));
    const fire = () => this.sendSocketNotification("PRESENCE_REFRESH", { members: normalized });
    fire();
    this.presenceTimer = setInterval(fire, Math.max(10, cfg.refreshSeconds || 30) * 1000);
  },

  _fmtSince(iso) {
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return "";
      return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    } catch (e) { return ""; }
  },

  renderPresence() {
    if (!this.root || !Array.isArray(this.presence)) return;
    const strip = this.root.querySelector(".hd-presence");
    if (!strip) return;
    const colorMap = (this.config.eventColors && this.config.eventColors.calendars) || {};
    strip.innerHTML = "";
    this.presence.forEach((m) => {
      const colorName = colorMap[m.name] || "gray";
      const pair = window.OpenSkyEventColors ? window.OpenSkyEventColors.pair(colorName) : ["#eee", "#9ca3af"];
      const solid = pair[1];
      const cell = document.createElement("div");
      cell.className = "hd-presence-cell";
      cell.style.setProperty("--pc", solid);
      const av = document.createElement("div"); av.className = "hd-presence-av";
      if (m.hasPhoto) {
        const img = document.createElement("img"); img.alt = ""; img.src = `/opensky-presence-avatar/${encodeURIComponent(m.entity)}?v=${Math.floor(Date.now() / 300000)}`;
        img.onerror = () => { img.remove(); av.classList.add("fallback"); av.textContent = (m.name[0] || "?").toUpperCase(); };
        av.appendChild(img);
      } else {
        av.classList.add("fallback");
        av.textContent = (m.name[0] || "?").toUpperCase();
      }
      cell.appendChild(av);
      const txt = document.createElement("div"); txt.className = "hd-presence-text";
      const name = document.createElement("div"); name.className = "hd-presence-name"; name.textContent = m.name;
      const state = document.createElement("div"); state.className = "hd-presence-state";
      if (m.batteryLow && m.battery != null) {
        const batt = document.createElement("span"); batt.className = "hd-presence-batt";
        batt.textContent = `${m.battery}%`;
        state.appendChild(batt);
      }
      const label = document.createElement("span"); label.textContent = m.label || "";
      state.appendChild(label);
      txt.appendChild(name); txt.appendChild(state);
      // "since 9:20 AM" line — skip when they're home (the common case) or we don't have a timestamp
      if (m.since && m.state !== "home") {
        const sinceLine = document.createElement("div");
        sinceLine.className = "hd-presence-since";
        sinceLine.textContent = `since ${this._fmtSince(m.since)}`;
        txt.appendChild(sinceLine);
      }
      cell.appendChild(txt);
      strip.appendChild(cell);
    });
  },

  // Preload, then crossfade. Two portrait photos → side by side, each filling its half. A single photo close to the
  // card's shape fills the card; any other single photo is shown whole on a blurred copy of itself (no cropped heads).
  showPhoto(p) {
    const card = this.root && this.root.querySelector(".hd-photo");
    const photos = ((p && p.photos) || []).filter((ph) => ph && ph.id).slice(0, 2);
    if (!card || !photos.length) { this.photoPending = 0; return; }
    this.currentPhotos = photos;   // openPhotoPreview() uses this to show the same shot(s) full-screen
    const url = (ph) => `/opensky-photo/${encodeURIComponent(ph.id)}`;
    const load = (ph) => new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = reject; img.src = url(ph); });
    Promise.all(photos.map(load)).then((imgs) => {
      this.photoPending = 0;
      const box = card.getBoundingClientRect();
      const layer = document.createElement("div");
      layer.className = "hd-ph-layer" + (photos.length === 2 ? " pair" : "");
      photos.forEach((ph, k) => {
        const img = imgs[k];
        const cellRatio = photos.length === 2 ? (box.width / 2) / box.height : box.width / box.height;
        const cover = box.height > 0 && Math.abs(img.naturalWidth / img.naturalHeight - cellRatio) < 0.45;
        const cell = document.createElement("div");
        cell.className = "hd-ph-cell" + (cover ? " cover" : "");
        cell.innerHTML = `<div class="hd-ph-blur"></div><img class="hd-ph-img" alt="">`;
        cell.querySelector(".hd-ph-blur").style.backgroundImage = `url("${url(ph)}")`;
        cell.querySelector(".hd-ph-img").src = url(ph);
        const caption = this.photoCaption(ph);
        if (caption) { const c = document.createElement("div"); c.className = "hd-ph-caption"; c.textContent = caption; cell.appendChild(c); }
        layer.appendChild(cell);
      });
      card.appendChild(layer);
      requestAnimationFrame(() => requestAnimationFrame(() => layer.classList.add("shown")));
      setTimeout(() => { [...card.querySelectorAll(".hd-ph-layer")].slice(0, -1).forEach((l) => l.remove()); card.querySelector(".hd-photo-empty")?.remove(); }, 1200);
    }).catch(() => { this.photoPending = 0; });
  },

  photoCaption(p) {
    const d = p.date ? new Date(p.date) : null;
    const date = d && !isNaN(d) ? d.toLocaleDateString(this.locale(), { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "";
    return [date, p.place].filter(Boolean).join(" · ");
  },

  // Full-screen photo preview on tap. Pauses the slideshow, opens an overlay with the current photo(s) at
  // their natural size on a dim background, auto-closes after 60s or on tap. Enriches the normal caption
  // with "On this day · X years ago" when the shot was taken on today's month+day.
  openPhotoPreview() {
    const photos = (this.currentPhotos || []).slice(0, 2);
    if (!photos.length || this.photoPreview) return;
    clearInterval(this.photoTimer); this.photoTimer = null;
    const overlay = document.createElement("div");
    overlay.className = "hd-photo-preview";
    const close = () => {
      if (this.photoPreviewTimer) { clearTimeout(this.photoPreviewTimer); this.photoPreviewTimer = null; }
      overlay.remove(); this.photoPreview = null;
      this.startPhotos(true);   // resume the slideshow interval (no immediate next: the current photo stays up)
    };
    // Close only when the tap lands on the dim background itself — not on a photo, caption, or button
    overlay.onclick = (e) => { if (e.target === overlay) close(); };

    const imgs = document.createElement("div");
    imgs.className = "hd-photo-preview-imgs" + (photos.length === 2 ? " pair" : "");
    imgs.onclick = (e) => { if (e.target === imgs) close(); };   // gap between photos still closes
    let selectedIdx = 0;   // in a pair, the chosen photo for Send-to-phone and the caption
    const imgEls = [];
    const capEl = document.createElement("div");
    capEl.className = "hd-photo-preview-cap";
    const applySelection = () => {
      imgEls.forEach((el, k) => el.classList.toggle("selected", k === selectedIdx));
      capEl.textContent = this.photoPreviewCaption(photos[selectedIdx]) || "";
      capEl.style.display = capEl.textContent ? "" : "none";
    };
    photos.forEach((ph, i) => {
      const img = document.createElement("img");
      img.className = "hd-photo-preview-img";
      img.src = `/opensky-photo/${encodeURIComponent(ph.id)}`;
      img.alt = "";
      if (photos.length > 1) {
        img.onclick = (e) => { e.stopPropagation(); selectedIdx = i; applySelection(); };
      }
      imgs.appendChild(img);
      imgEls.push(img);
    });
    overlay.appendChild(imgs);
    overlay.appendChild(capEl);

    // Send-to-phone pill buttons (photos.sendTo in opensky.json). Each button sends the CURRENTLY selected
    // photo — so a pair preview lets you pick which one to share. e.stopPropagation keeps the overlay
    // click-to-close from firing underneath the button.
    const recipients = (this.config.photos && Array.isArray(this.config.photos.sendTo)) ? this.config.photos.sendTo : [];
    if (recipients.length && photos[0] && photos[0].id) {
      const bar = document.createElement("div");
      bar.className = "hd-photo-preview-send";
      recipients.forEach((who) => {
        if (!who || !who.name || !who.haNotify) return;
        const btn = document.createElement("button");
        btn.className = "hd-photo-preview-btn";
        btn.style.setProperty("--pc", who.color || "#9ca3af");
        const initial = document.createElement("b"); initial.textContent = (who.name[0] || "?").toUpperCase();
        const label = document.createElement("span"); label.textContent = `Send to ${who.name}'s phone`;
        btn.appendChild(initial); btn.appendChild(label);
        btn.onclick = (e) => { e.stopPropagation(); this.sendPhotoToPhone(who, photos[selectedIdx].id, btn); };
        bar.appendChild(btn);
      });
      overlay.appendChild(bar);
    }
    applySelection();
    document.body.appendChild(overlay);
    this.photoPreview = overlay;
    this.photoPreviewTimer = setTimeout(close, 60000);
  },

  sendPhotoToPhone(who, assetId, btn) {
    btn.disabled = true;
    this._pendingSend = { who, btn };
    this.sendSocketNotification("PHOTO_SEND", { assetId, haNotify: who.haNotify, name: who.name });
  },

  // "On this day · 3 years ago · Virginia Beach, Va." when the date matches today's month+day;
  // "3 years ago · Dec 13, 2023 · Virginia Beach, Va." otherwise; place-only when there's no date.
  photoPreviewCaption(p) {
    const d = p.date ? new Date(p.date) : null;
    if (!d || isNaN(d)) return p.place || "";
    const now = new Date();
    const years = now.getFullYear() - d.getFullYear();
    const sameDay = now.getMonth() === d.getMonth() && now.getDate() === d.getDate();
    const fullDate = d.toLocaleDateString(this.locale(), { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    const parts = [];
    if (sameDay && years > 0) parts.push(`On this day · ${years} year${years === 1 ? "" : "s"} ago`);
    else if (years > 0) { parts.push(`${years} year${years === 1 ? "" : "s"} ago`); parts.push(fullDate); }
    else parts.push(fullDate);
    if (p.place) parts.push(p.place);
    return parts.join(" · ");
  },

  /* ======================= calendar ======================= */
  allEvents() {
    const seen = new Set(), out = [];
    for (const list of this.pools.values()) {
      for (const raw of list) {
        const ev = this.normalize(raw);
        const key = `${ev.title}|${ev.startDate}|${ev.calendarName}`;
        if (!seen.has(key)) { seen.add(key); out.push(ev); }
      }
    }
    return out;
  },

  normalize(ev) {
    const clean = (v) => (v && v !== "undefined" && v !== "false" ? String(v) : "");
    const start = Number(ev.startDate), end = Number(ev.endDate);
    return {
      title: String(ev.title || "").trim(), calendarName: ev.calendarName || "",
      startDate: start, endDate: Number.isFinite(end) && end > 0 ? end : start,
      allDay: ev.fullDayEvent === true || ev.fullDayEvent === "true",
      location: clean(ev.location), description: clean(ev.description), color: ev.color || "", colorName: ev.colorName || null
    };
  },

  dayStart(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); },

  eventsBetween(events, from, to) {
    return events
      .filter((ev) => { const end = ev.endDate > ev.startDate ? ev.endDate : ev.startDate + 1; return ev.startDate < to.getTime() && end > from.getTime(); })
      .sort((a, b) => (b.allDay - a.allDay) || (a.startDate - b.startDate));
  },

  isOver(ev) { return !ev.allDay && ev.endDate < Date.now(); },
  overCount() { return this.allEvents().filter((ev) => this.isOver(ev)).length; },

  // A day with more events than fit: what's still to come goes first, then the latest finished ones if there's room
  // (shown in the day's usual order).
  eventsThatFit(events, max) {
    if (events.length <= max) return events;
    const room = max - 1;                                  // the last line is "+N more"
    const coming = events.filter((ev) => !this.isOver(ev)).slice(0, room);
    const over = events.filter((ev) => this.isOver(ev)), spare = room - coming.length;
    const keep = new Set([...coming, ...(spare > 0 ? over.slice(-spare) : [])]);
    return events.filter((ev) => keep.has(ev));
  },

  renderCalAlert() {
    const el = this.root && this.root.querySelector(".hd-cal-alert");
    if (!el) return;
    const now = Date.now(), bad = Object.entries(this.calProblems || {}).filter(([, p]) => now - p.since >= this.config.calendarAlertAfter);
    el.hidden = !bad.length;
    if (!bad.length) return;
    el.textContent = bad.length === 1 ? `${bad[0][0]} isn't loading` : `${bad.length} calendars aren't loading`;
    el.onclick = () => window.OpenSkyToast(`${bad.map(([n, p]) => `${n}: ${p.message}`).join(" · ")} — fix it in Settings → Set up from your phone → Calendars`, "error");
  },

  renderCalendar() {
    if (!this.root) return;
    const week = this.root.querySelector(".hd-week");
    const events = this.allEvents();
    this.drawnOver = this.overCount();
    const first = this.dayStart(new Date());
    first.setDate(first.getDate() + this.weekOffset * 7);
    const todayKey = this.dayStart(new Date()).getTime();
    const last = new Date(first); last.setDate(last.getDate() + 6);
    const fmt = (d, o) => d.toLocaleDateString(this.locale(), o);
    this.root.querySelector(".hd-week-range").textContent =
      `${fmt(first, { month: "short", day: "numeric" })} – ${fmt(last, { month: first.getMonth() === last.getMonth() ? undefined : "short", day: "numeric" })}`;
    this.root.querySelector(".hd-today").classList.toggle("active", this.weekOffset === 0);
    week.innerHTML = "";
    for (let i = 0; i < 7; i++) {
      const day = new Date(first); day.setDate(first.getDate() + i);
      const next = new Date(day); next.setDate(day.getDate() + 1);
      week.appendChild(this.dayTile(day, this.eventsBetween(events, day, next), day.getTime() === todayKey));
    }
    const nwStart = new Date(first); nwStart.setDate(first.getDate() + 7);
    const nwEnd = new Date(nwStart); nwEnd.setDate(nwStart.getDate() + 7);
    week.appendChild(this.nextWeekTile(nwStart, nwEnd, this.eventsBetween(events, nwStart, nwEnd)));
    this.fitTitles();
  },

  dayTile(day, events, isToday) {
    const tile = document.createElement("div");
    tile.className = "hd-day" + (isToday ? " hd-is-today" : "");
    const weather = this.forecast[this.dateKey(day)];
    tile.innerHTML = `
      <div class="hd-day-head">
        <span class="hd-day-name">${day.toLocaleDateString(this.locale(), { weekday: "short" })}</span>
        <span class="hd-day-num">${day.getDate()}</span>
        <span class="hd-day-wx">${weather ? `${this.weatherIcon(weather.id)}<span>${weather.high}°</span>` : ""}</span>
      </div>
      <div class="hd-day-count"><span>${events.length ? `${events.length} event${events.length > 1 ? "s" : ""}` : ""}</span>${this.pickupIcons(day)}</div>
      <div class="hd-day-events"></div>`;
    const list = tile.querySelector(".hd-day-events");
    const shown = this.eventsThatFit(events, this.config.maxEventsPerDay);
    shown.forEach((ev) => list.appendChild(this.eventPill(ev, day)));
    if (events.length > shown.length) {
      const more = document.createElement("button");
      more.className = "hd-more";
      more.textContent = `+${events.length - shown.length} more`;
      list.appendChild(more);
    }
    tile.onclick = (e) => { if (!e.target.closest(".hd-event")) this.sendNotification("CALENDAR_DAY_CLICKED", { date: day.getTime(), events }); };
    return tile;
  },

  eventPill(ev, day) {
    const pill = document.createElement("button");
    pill.className = "hd-event" + (this.isOver(ev) ? " passed" : "");
    if (window.OpenSkyEventColors) pill.setAttribute("style", window.OpenSkyEventColors.vars(ev));
    pill.innerHTML = `<span class="hd-event-title"></span><span class="hd-event-time"></span>`;
    pill.querySelector(".hd-event-title").textContent = ev.title;
    pill.querySelector(".hd-event-time").textContent = this.when(ev, day);
    pill.onclick = () => this.sendNotification("CALENDAR_EVENT_CLICKED", ev);
    return pill;
  },

  when(ev, day) {
    if (ev.allDay) return "All day";
    const start = new Date(ev.startDate), end = new Date(ev.endDate);
    const twelve = !(typeof config !== "undefined" && config.timeFormat === 24);
    const t = (d) => d.toLocaleTimeString(this.locale(), { hour: "numeric", minute: "2-digit", hour12: twelve }).replace(/:00(?= ?[AP]M)/, "");
    const onDay = (d) => d.toDateString() === day.toDateString();
    if (!onDay(start) && !onDay(end)) return "All day";
    if (!onDay(start)) return `Until ${t(end)}`;
    if (end.getTime() === start.getTime()) return t(start);
    return onDay(end) ? `${t(start)} – ${t(end)}` : `${t(start)} →`;
  },

  nextWeekTile(from, to, events) {
    const tile = document.createElement("div");
    tile.className = "hd-day hd-nextweek";
    const last = new Date(to); last.setDate(last.getDate() - 1);
    const f = (d) => d.toLocaleDateString(this.locale(), { month: "short", day: "numeric" });
    tile.innerHTML = `
      <div class="hd-day-head"><span class="hd-day-name hd-nw-title">Next Week</span></div>
      <div class="hd-day-count">${f(from)} – ${f(last)}${events.length ? ` · ${events.length} event${events.length === 1 ? "" : "s"}` : ""}</div>
      <div class="hd-nw-list"></div>`;
    const list = tile.querySelector(".hd-nw-list");
    events.slice(0, 5).forEach((ev) => {
      const row = document.createElement("div");
      row.className = "hd-nw-row";
      const bar = window.OpenSkyEventColors ? window.OpenSkyEventColors.bar(ev) : "#9ca3af";
      row.innerHTML = `<span class="hd-nw-dot" style="background:${bar}"></span><span class="hd-nw-day"></span><span class="hd-nw-name"></span>`;
      row.querySelector(".hd-nw-day").textContent = new Date(ev.startDate).toLocaleDateString(this.locale(), { weekday: "short" });
      row.querySelector(".hd-nw-name").textContent = ev.title;
      list.appendChild(row);
    });
    if (events.length > 5) {
      const more = document.createElement("div");
      more.className = "hd-nw-more";
      more.textContent = `+${events.length - 5} more`;
      list.appendChild(more);
    }
    tile.onclick = () => { this.weekOffset++; this.renderCalendar(); };
    return tile;
  },

  /* ======================= weather ======================= */
  dateKey(d) { const pad = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; },

  weatherIcon(id) {
    const hd = MM.getModules().withClass("MMM-OpenSky-Header")[0];
    return hd && typeof hd._svgForWeatherId === "function" && id != null ? `<span class="hd-wx-icon">${hd._svgForWeatherId(id)}</span>` : "";
  },

  /* ======================= lists ======================= */
  renderLists() {
    if (!this.root) return;
    let all = [...this.lists.entries()].flatMap(([source, lists]) => lists.map((l) => ({ ...l, source })));
    // homeLists (opensky.json → per-list "home": true) narrows the Home card to a chosen subset. The full
    // Lists page still shows everything — this only changes what goes on the Home page.
    const whitelist = Array.isArray(this.config.homeLists) ? this.config.homeLists : [];
    if (whitelist.length) all = all.filter((l) => whitelist.includes(l.title || l.name));   // the broadcast uses `title`; keep `name` as a fallback
    const camFeeds = (this.config.cameras && Array.isArray(this.config.cameras.feeds)) ? this.config.cameras.feeds.slice(0, 2) : [];
    const haveCams = camFeeds.length > 0;
    const card = this.root.querySelector(".hd-lists");
    const hasContent = all.length || haveCams;
    card.hidden = !hasContent;
    this.root.classList.toggle("hd-no-lists", !hasContent);
    const cols = card.querySelector(".hd-list-columns");
    const listSlots = Math.min(all.length, haveCams ? 2 : 3);
    cols.style.setProperty("--list-count", Math.max(1, (haveCams ? 1 : 0) + listSlots));
    cols.innerHTML = "";
    if (haveCams) cols.appendChild(this.renderCameraColumn(camFeeds));
    all.slice(0, listSlots).forEach((list, idx) => {
      const send = (n, extra) => this.sendNotification(n, { source: list.source, listId: list.id, ...extra });
      cols.appendChild(window.OpenSkyListColumn.render(list, {
        add: () => send("OPENSKY_LIST_ADD"),
        check: (item, el) => send("OPENSKY_LIST_CHECK", { item, el }),
        edit: (item) => send("OPENSKY_LIST_EDIT", { item })
      }, { alt: (haveCams ? 1 + idx : idx) % 2 === 1 }));
    });
  },

  // One column in the Lists card. Two snapshot tiles stacked, each refreshed on a slow interval.
  // We intentionally don't stream MJPEG — decoding a continuous stream spun the Pi's fans. Tap a
  // tile → full-screen snapshot view (faster refresh); close by tapping anywhere on the overlay.
  renderCameraColumn(feeds) {
    const col = document.createElement("div");
    col.className = "hd-cam-column";
    if (this._camTileTimers) this._camTileTimers.forEach((id) => clearInterval(id));
    this._camTileTimers = [];
    feeds.forEach((cam) => {
      const tile = document.createElement("button");
      tile.className = "hd-cam-tile";
      tile.title = cam.name || cam.entity;
      const img = document.createElement("img");
      img.alt = "";
      const refresh = () => { img.src = `/opensky-camera/${encodeURIComponent(cam.entity)}?t=${Date.now()}`; };
      refresh();
      this._camTileTimers.push(setInterval(refresh, 15000));   // every 15s is plenty for a glance tile
      const label = document.createElement("span"); label.className = "hd-cam-name"; label.textContent = cam.name || cam.entity;
      tile.appendChild(img); tile.appendChild(label);
      tile.onclick = (e) => { e.stopPropagation(); this.openCameraFullscreen(cam); };
      col.appendChild(tile);
    });
    return col;
  },

  openCameraFullscreen(cam) {
    if (this.camOverlay) return;
    const overlay = document.createElement("div");
    overlay.className = "hd-cam-overlay";
    const hi = cam.highResEntity || cam.entity;
    const img = document.createElement("img");
    img.alt = "";
    const refresh = () => { img.src = `/opensky-camera/${encodeURIComponent(hi)}?t=${Date.now()}`; };
    refresh();
    const refreshTimer = setInterval(refresh, 2000);   // fullscreen updates every 2s — close to live without the CPU cost
    const name = document.createElement("div"); name.className = "hd-cam-overlay-name"; name.textContent = cam.name || cam.entity;
    overlay.appendChild(img); overlay.appendChild(name);
    const close = () => {
      clearInterval(refreshTimer);
      img.src = "";
      overlay.remove(); this.camOverlay = null;
      if (this.camOverlayTimer) { clearTimeout(this.camOverlayTimer); this.camOverlayTimer = null; }
    };
    overlay.onclick = close;
    document.body.appendChild(overlay);
    this.camOverlay = overlay;
    this.camOverlayTimer = setTimeout(close, 2 * 60 * 1000);   // safety: auto-close after 2 minutes
  },

  /* ======================= curbside pickup ======================= */
  // Small icons next to the "N events" counter: trash can (+ recycling) on trash day, leaf on yard-waste days.
  // From a pickup calendar (calendar link with "role": "pickup"): what its events on that day say, by keyword
  pickupFromCalendar(day) {
    const c = { trash: false, recycling: false, yard: false, expected: false, moved: null };
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime(), end = start + 86400000;
    for (const ev of this.pickupEvents || []) {
      const t = Number(ev.startDate);
      if (!(t >= start && t < end)) continue;
      const title = String(ev.title || "").toLowerCase();
      if (/recycl/.test(title)) c.recycling = true;
      if (/yard|leaf|leaves|garden|green ?waste|compost|organic|brush|christmas tree/.test(title)) c.yard = true;
      if (/trash|garbage|refuse|rubbish|black bin|general waste|landfill|solid waste/.test(title) || (/waste|bin|collection|pickup|pick-up/.test(title) && !c.recycling && !c.yard)) c.trash = true;
    }
    return c;
  },

  pickupIcons(day) {
    const fromCal = this.pickupEvents && this.pickupEvents.length ? this.pickupFromCalendar(day) : null;
    if ((!this.config.pickup || !window.OpenSkyPickup) && !fromCal) return "";
    const rules = this.config.pickup && window.OpenSkyPickup ? window.OpenSkyPickup.collectionsOn(day, this.config.pickup) : {};
    // both can be on: the calendar adds to the trash-day rules
    const c = fromCal ? { trash: !!(rules.trash || fromCal.trash), recycling: !!(rules.recycling || fromCal.recycling), yard: !!(rules.yard || fromCal.yard), expected: !!rules.expected && !fromCal.yard, moved: rules.moved || null } : rules;
    const why = c.moved ? ` (moved a day for ${c.moved})` : "";
    // recycling gets its own icon unless it always comes with the trash (weekly, in the trash-day rules)
    const weeklyRecycling = !fromCal && !(this.config.pickup && this.config.pickup.recycling && this.config.pickup.recycling.every === 2);
    const svg = (paths) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
    let html = "";
    if (c.trash) html += `<span class="hd-pickup hd-pickup-trash" title="${weeklyRecycling ? "Trash & recycling" : "Trash"}${why}">${svg(`<path d="M4 7h16M10 3.5h4M6 7l1 13a1.5 1.5 0 0 0 1.5 1.4h7A1.5 1.5 0 0 0 17 20l1-13"/><path d="M10 11v6M14 11v6"/>`)}</span>`;
    if (c.recycling && !weeklyRecycling) html += `<span class="hd-pickup hd-pickup-recycle" title="Recycling${why}">${svg(`<path d="M7 19H4.8a1.8 1.8 0 0 1-1.6-2.7L5.4 12.5"/><path d="M11 19h8.2a1.8 1.8 0 0 0 1.6-2.7l-1.2-2.1"/><path d="M14 16l-3 3 3 3"/><path d="M8.3 7.8 10.5 4a1.8 1.8 0 0 1 3.1 0l1.2 2.1"/><path d="M13.4 6.5l4.2-.9.9 4.2"/><path d="M8.6 12.3 5.4 12.5 4.2 9.3"/>`)}</span>`;
    if (c.yard) html += `<span class="hd-pickup hd-pickup-yard${c.expected ? " hd-pickup-expected" : ""}" title="Yard waste${c.expected ? " (expected — this year's schedule isn't published yet)" : why}">${svg(`<path d="M5 19c0-8 5-14 15-15 0 10-6 15-13 15"/><path d="M5 19c3-4 6-7 10-10"/>`)}</span>`;
    return html ? `<span class="hd-pickups">${html}</span>` : "";
  },

  /* ======================= icons ======================= */
  icon(name) {
    const p = {
      calendar: `<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>`,
      list: `<rect x="4" y="3" width="16" height="18" rx="3"/><path d="M8 8h8M8 12h8M8 16h5"/>`,
      image: `<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>`,
      left: `<path d="M15 5l-7 7 7 7"/>`, right: `<path d="M9 5l7 7-7 7"/>`, plus: `<path d="M12 5v14M5 12h14"/>`
    }[name];
    return `<svg class="hd-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  }
});
