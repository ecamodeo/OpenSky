/* MMM-OpenSky-SportsPage — the full "Sports" dashboard page.
 *
 * Config (threaded from opensky.json → sports; shared with MMM-OpenSky-Sports on the Home row):
 *   { cards: [...same shape as MMM-OpenSky-Sports...], refreshMinutes, hideAfterDays }
 *
 * Renders a large grid of cards (one per team), and a right-rail "Coming Up" list aggregated across all cards.
 * Live games still poll every minute; otherwise refreshMinutes.
 */
Module.register("MMM-OpenSky-SportsPage", {
  defaults: { cards: [], refreshMinutes: 5, hideAfterDays: 30, upcomingCount: 6 },

  getStyles() { return ["MMM-OpenSky-SportsPage.css"]; },

  start() {
    this.state = new Map();      // key → { card, next, upcoming, error, at }
    this._timers = new Map();
    (this.config.cards || []).forEach((c) => this._poll(c));
  },

  _key(c) {
    if (c.entity && String(c.entity).startsWith("sensor.")) return `tt:${c.entity}`;
    if (c.source === "haCalendar") return `ha:${c.entity}`;
    return `espn:${c.league}:${String(c.team || "").toUpperCase()}`;
  },

  _poll(card) {
    const key = this._key(card);
    clearTimeout(this._timers.get(key));
    this.sendSocketNotification("SPORTSPAGE_FETCH", {
      key, card, daysAhead: this.config.hideAfterDays, upcomingCount: this.config.upcomingCount
    });
    const st = this.state.get(key);
    const live = st && st.next && st.next.state === "in";
    const nextMs = (live ? 1 : Math.max(1, this.config.refreshMinutes)) * 60 * 1000;
    this._timers.set(key, setTimeout(() => this._poll(card), nextMs));
  },

  socketNotificationReceived(n, p) {
    if (n !== "SPORTSPAGE_RESULT" || !p || !p.key) return;
    const card = (this.config.cards || []).find((c) => this._key(c) === p.key);
    this.state.set(p.key, { card, next: p.next || null, upcoming: p.upcoming || [], error: p.error || null, at: Date.now() });
    this.updateDom(0);
  },

  getDom() {
    const root = document.createElement("div");
    root.className = "sp-root";
    root.innerHTML = `
      <header class="sp-head">
        <div class="sp-kicker">Team Tracker · ESPN</div>
        <div class="sp-title">Sports</div>
      </header>
      <div class="sp-body">
        <div class="sp-grid"></div>
        <aside class="sp-rail">
          <div class="sp-rail-head">Coming Up</div>
          <div class="sp-rail-list"></div>
        </aside>
      </div>
    `;
    const grid = root.querySelector(".sp-grid");
    (this.config.cards || []).forEach((c) => {
      const st = this.state.get(this._key(c));
      grid.appendChild(this._renderCard(c, st));
    });
    this._renderRail(root.querySelector(".sp-rail-list"));
    return root;
  },

  _renderCard(card, st) {
    const el = document.createElement("section");
    el.className = "sp-card";
    const color = this._safeColor(card.color);
    if (color) el.style.setProperty("--sp-team", color);

    const next = st && st.next;
    const league = (next && next.league) || this._leagueLabel(card);
    const title = (next && next.us && next.us.name) || (next && next.teamName) || card.name || card.team || "Team";

    const head = `
      <div class="sp-card-top">
        <span class="sp-card-title">${this._esc(title)}${league ? ` <span class="sp-card-league">· ${this._esc(league)}</span>` : ""}</span>
        ${next ? `<span class="sp-card-when">${this._esc(this._whenPill(next))}</span>` : ""}
      </div>`;

    if (!st) { el.innerHTML = head + `<div class="sp-card-empty">Loading…</div>`; return el; }
    if (st.error && !next) { el.innerHTML = head + `<div class="sp-card-empty">${this._esc(st.error)}</div>`; return el; }
    if (!next) { el.innerHTML = head + `<div class="sp-card-empty">No game in the next ${this.config.hideAfterDays} days</div>`; return el; }

    // F1 (and any other single-competitor event) gets a solo-driver layout; team sports get the matchup grid.
    if (next.league === "F1" || (card.entity && /f1/i.test(card.entity))) {
      el.innerHTML = head + this._renderF1Body(card, next);
      return el;
    }

    const t1 = next.us, t2 = next.them;
    const hero = next.state === "in"
      ? `<div class="sp-card-score">${this._esc(t1.score || "0")} – ${this._esc(t2.score || "0")}<div class="sp-card-live">${this._esc(next.detail || "LIVE")}</div></div>`
      : next.state === "post"
      ? `<div class="sp-card-score">${this._esc(t1.score || "0")} – ${this._esc(t2.score || "0")}<div class="sp-card-final">${t1.winner ? "W" : t2.winner ? "L" : "F"}</div></div>`
      : `<div class="sp-card-time">${this._esc(this._fmtTime(next.start))}<div class="sp-card-day">${this._esc(this._fmtDayLong(next.start))}</div></div>`;

    const home = next.home;
    const footerParts = [
      home ? "Home" : "Away",
      next.venue || "",
      next.network || "",
      next.odds || ""   // "BUF -3" style
    ].filter(Boolean);

    el.innerHTML = head + `
      <div class="sp-card-matchup">
        <div class="sp-team sp-team-us">
          <div class="sp-team-logo">${this._logoImg(t1)}</div>
          <div class="sp-team-name">${this._esc(t1.name || t1.abbr || "")}</div>
          ${t1.record ? `<div class="sp-team-rec">${this._esc(t1.record)}</div>` : ""}
        </div>
        <div class="sp-card-hero">${hero}</div>
        <div class="sp-team sp-team-them">
          <div class="sp-team-logo">${this._logoImg(t2)}</div>
          <div class="sp-team-name">${this._esc(t2.name || t2.abbr || "")}</div>
          ${t2.record ? `<div class="sp-team-rec">${this._esc(t2.record)}</div>` : ""}
        </div>
      </div>
      <div class="sp-card-foot">${this._esc(footerParts.join(" · "))}</div>`;
    return el;
  },

  // F1 (single driver). Hero shows finishing position post-race, race-time countdown pre-race.
  _renderF1Body(card, next) {
    const driver = next.us || {};
    const constructor = card.name || card.team || "";   // "Mercedes"
    const pos = Number(next.us && next.us.score);
    const hero = next.state === "post" && Number.isFinite(pos) && pos > 0
      ? `<div class="sp-card-f1-pos"><span class="sp-card-f1-p">P</span>${pos}</div>`
      : next.state === "in"
      ? `<div class="sp-card-f1-pos">${this._esc(next.detail || "LIVE")}</div>`
      : `<div class="sp-card-time">${this._esc(this._fmtTime(next.start))}<div class="sp-card-day">${this._esc(this._fmtDayLong(next.start))}</div></div>`;
    const grandPrix = this._shortenGpName(next.eventName || "");
    const city = (next.venue || "").split("·")[1] ? (next.venue || "").split("·")[1].trim() : "";
    const circuit = (next.venue || "").split("·")[0] ? (next.venue || "").split("·")[0].trim() : "";
    const footerParts = [circuit, next.network || ""].filter(Boolean);
    return `
      <div class="sp-f1-row">
        <div class="sp-f1-driver">
          <div class="sp-f1-flag">${this._logoImg(driver)}</div>
          <div class="sp-f1-ident">
            <div class="sp-f1-name">${this._esc(driver.name || "Driver")}</div>
            <div class="sp-f1-team">${this._esc(constructor)} · Race</div>
          </div>
        </div>
        <div class="sp-card-hero sp-card-hero-f1">${hero}</div>
      </div>
      ${grandPrix ? `<div class="sp-f1-gp">${this._esc(grandPrix)}${city ? ` <span class="sp-f1-city">· ${this._esc(city)}</span>` : ""}</div>` : ""}
      <div class="sp-card-foot">${this._esc(footerParts.join(" · "))}</div>`;
  },

  // "Etihad Airways Abu Dhabi GP" → "Abu Dhabi GP". Strips the sponsor prefix.
  _shortenGpName(full) {
    if (!full) return "";
    const m = String(full).match(/([A-Z][\w'\.]*(?:\s+[A-Z][\w'\.]*)*)\s+(Grand Prix|GP)\b/);
    return m ? `${m[1]} ${m[2]}` : full;
  },

  _fmtDayLong(ms) {
    const now = new Date();
    const d = new Date(ms);
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return "TODAY";
    const tom = new Date(now); tom.setDate(now.getDate() + 1);
    if (d.toDateString() === tom.toDateString()) return "TOMORROW";
    return d.toLocaleDateString(undefined, { weekday: "long" }).toUpperCase();
  },

  _renderRail(list) {
    // Flatten upcoming across cards; include each card's "next" too (dedupe by start+opp)
    const all = [];
    for (const [key, st] of this.state) {
      const card = st.card;
      const entries = st.upcoming.slice();
      if (st.next && !entries.find((g) => g.start === st.next.start)) entries.unshift(st.next);
      entries.forEach((g) => {
        if (g.state === "post") return;   // already played
        all.push({ key, card, game: g });
      });
    }
    all.sort((a, b) => a.game.start - b.game.start);
    const top = all.slice(0, 12);

    if (!top.length) {
      list.innerHTML = `<div class="sp-rail-empty">Nothing scheduled.</div>`;
      return;
    }
    list.innerHTML = "";
    top.forEach(({ card, game }) => {
      const row = document.createElement("div");
      row.className = "sp-rail-row";
      const color = this._safeColor(card.color);
      if (color) row.style.setProperty("--sp-team", color);
      const dayLabel = this._fmtDayUpper(game.start);
      const time = this._fmtTime(game.start);
      const home = game.home;
      const opp = game.them;
      const matchTxt = `${home ? "vs" : "@"} ${opp.name || opp.abbr || "Opponent"}`;
      const teamSub = (game.us && game.us.name) || game.teamName || card.name || card.team || "";
      row.innerHTML = `
        <div class="sp-rail-when">
          <div class="sp-rail-day">${this._esc(dayLabel)}</div>
          <div class="sp-rail-time">${this._esc(time)}</div>
        </div>
        <div class="sp-rail-main">
          <div class="sp-rail-title">${this._logoImgInline(opp)}<span>${this._esc(matchTxt)}</span></div>
          <div class="sp-rail-sub">${this._esc(teamSub)}${game.network ? ` · ${this._esc(game.network)}` : ""}</div>
        </div>`;
      list.appendChild(row);
    });
  },

  _whenPill(g) {
    if (g.state === "in") return "LIVE";
    if (g.state === "post") return "FINAL";
    const now = Date.now();
    const diff = g.start - now;
    if (diff < 0) return "";
    const days = Math.floor(diff / 86400e3);
    if (days < 1) {
      const hrs = Math.floor(diff / 3600e3);
      if (hrs < 1) return "SOON";
      return hrs === 1 ? "IN 1 HR" : `IN ${hrs} HRS`;
    }
    if (days === 1) return "TOMORROW";
    if (days < 14) return `IN ${days} DAYS`;
    if (days < 60) return `IN ${Math.round(days / 7)} WKS`;
    return `IN ${Math.round(days / 30)} MONTHS`;
  },

  _leagueLabel(card) {
    if (card.source === "haCalendar") return (card.name || "Team").toUpperCase();
    const map = { nfl: "NFL", nhl: "NHL", nba: "NBA", wnba: "WNBA", mlb: "MLB", mls: "MLS", nwsl: "NWSL", epl: "EPL",
                  afl: "AFL", "college-football": "CFB", "mens-college-basketball": "MCBB" };
    return map[card.league] || String(card.league || "").toUpperCase();
  },

  _logoImg(t) {
    if (t && t.logo) return `<img src="${this._esc(t.logo)}" alt="" loading="lazy">`;
    return `<span class="sp-team-abbr">${this._esc((t && t.abbr) || "?")}</span>`;
  },
  _logoImgInline(t) {
    if (t && t.logo) return `<img class="sp-rail-logo" src="${this._esc(t.logo)}" alt="" loading="lazy">`;
    return `<span class="sp-rail-abbr">${this._esc((t && t.abbr) || "?")}</span>`;
  },

  _fmtTime(ms) {
    const d = new Date(ms);
    const hh = d.getHours();
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ampm = hh >= 12 ? "PM" : "AM";
    const h12 = ((hh + 11) % 12) + 1;
    return `${h12}:${mm} ${ampm}`;
  },

  _fmtDayUpper(ms) {
    const now = new Date();
    const d = new Date(ms);
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return "TODAY";
    const tom = new Date(now); tom.setDate(now.getDate() + 1);
    if (d.toDateString() === tom.toDateString()) return "TOMORROW";
    return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }).toUpperCase();
  },

  _safeColor(c) {
    if (!c) return null;
    const s = String(c).trim();
    return /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(s) ? s : null;
  },

  _esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`); }
});
