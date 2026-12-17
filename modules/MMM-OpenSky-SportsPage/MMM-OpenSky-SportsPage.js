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
    if (c.source === "sidearmPlayer" && c.url) return `sap:${c.url}`;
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
    this.state.set(p.key, { card, next: p.next || null, upcoming: p.upcoming || [], player: p.player || null, error: p.error || null, at: Date.now() });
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

    // Sidearm player profile card gets its own render path
    if (card.source === "sidearmPlayer") {
      el.innerHTML = this._renderPlayerCard(card, st);
      return el;
    }

    const next = st && st.next;
    const league = (next && next.league) || this._leagueLabel(card);
    const title = (next && next.us && next.us.name) || (next && next.teamName) || card.name || card.team || "Team";

    const leagueLogo = next && next.leagueLogo;
    const head = `
      <div class="sp-card-top">
        <div class="sp-card-title-wrap">
          ${leagueLogo ? `<img class="sp-card-league-logo" src="${this._esc(leagueLogo)}" alt="">` : ""}
          <span class="sp-card-title">${this._esc(title)}${league ? ` <span class="sp-card-league">· ${this._esc(league)}</span>` : ""}</span>
        </div>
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
    const tz = this._extractTz(next.clock);
    const hero = next.state === "in"
      ? `<div class="sp-card-score">${this._esc(t1.score || "0")} – ${this._esc(t2.score || "0")}<div class="sp-card-live">${this._esc(next.detail || "LIVE")}</div></div>`
      : next.state === "post"
      ? `<div class="sp-card-score">${this._esc(t1.score || "0")} – ${this._esc(t2.score || "0")}<div class="sp-card-final">${t1.winner ? "W" : t2.winner ? "L" : "F"}</div></div>`
      : `<div class="sp-card-time">${this._esc(this._fmtTime(next.start))}<div class="sp-card-day">${this._esc(this._fmtDayLong(next.start))}</div>${tz ? `<div class="sp-card-tz">${this._esc(tz)}</div>` : ""}</div>`;

    // Footer: venue text on the left, each of network / odds / over-under as its own pill on the right.
    const home = next.home;
    const venueText = [home ? "Home" : "Away", next.venue || ""].filter(Boolean).join(" · ");
    const pills = [];
    if (next.network) pills.push({ text: next.network });
    if (next.odds)      pills.push({ text: next.odds, kind: "odds" });
    if (next.overunder) pills.push({ text: next.overunder });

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
      <div class="sp-card-foot">
        ${venueText ? `<span class="sp-foot-text">${this._esc(venueText)}</span>` : ""}
        ${pills.map((p) => `<span class="sp-foot-pill${p.kind ? ` sp-foot-pill-${p.kind}` : ""}">${this._esc(p.text)}</span>`).join("")}
      </div>`;
    return el;
  },

  // Pull the timezone off the end of Team Tracker's clock string ("12/18 - 7:30 PM EST" → "EST").
  // Live-game clocks ("11:42", "Q3 · 13:08") don't carry it; returns "" so the TZ row is skipped.
  _extractTz(clock) {
    const m = String(clock || "").match(/\b([A-Z]{2,5})$/);
    return m ? m[1] : "";
  },

  // F1 (single driver). Hero shows finishing position post-race, race-time countdown pre-race.
  // Shows constructor logo (card.logo), driver flag + name, big P{pos}, Grand Prix line,
  // podium strip (top 3 from last_play with user's driver highlighted), lap count pill.
  _renderF1Body(card, next) {
    const driver = next.us || {};
    const constructor = card.name || card.team || "";
    const pos = Number(next.us && next.us.score);
    const tz = this._extractTz(next.clock);
    const hero = next.state === "post" && Number.isFinite(pos) && pos > 0
      ? `<div class="sp-card-f1-pos"><span class="sp-card-f1-p">P</span>${pos}</div>`
      : next.state === "in"
      ? `<div class="sp-card-f1-pos">${this._esc(next.detail || "LIVE")}</div>`
      : `<div class="sp-card-hero-f1-pre"><div class="sp-card-time">${this._esc(this._fmtTime(next.start))}</div><div class="sp-card-day">${this._esc(this._fmtDayLong(next.start))}${tz ? ` · ${this._esc(tz)}` : ""}</div></div>`;

    // Grand Prix + city: event_name "Etihad Airways Abu Dhabi GP" → "Abu Dhabi GP"; city from location
    const grandPrix = this._shortenGpName(next.eventName || "");
    const city = this._cityFromLocation(next.venue || "");
    const circuit = this._circuitFromVenue(next.venue || "");

    // Podium strip (top 3 from last_play). Highlight our driver so it reads at a glance.
    const podium = this._parsePodium(next.lastPlay).slice(0, 3);
    const myLast = this._driverLastName(driver.name);
    const podiumHtml = podium.length ? `
      <div class="sp-f1-podium">
        ${podium.map((p, i) => {
          const medalCls = ["gold", "silver", "bronze"][i] || "";
          const me = myLast && p.name.toLowerCase().includes(myLast);
          return `<span class="sp-f1-p${me ? " me" : ""}"><span class="sp-f1-medal sp-f1-${medalCls}">${i + 1}</span>${this._esc(p.name)}</span>`;
        }).join("")}
      </div>` : "";

    const pills = [];
    if (next.laps) pills.push(`${next.laps} laps`);
    if (next.network) pills.push(next.network);

    const teamLogoHtml = card.logo
      ? `<img src="${this._esc(card.logo)}" alt="">`
      : this._mercedesFallbackSvg();   // for Mercedes specifically — stays visually correct even without a URL

    return `
      <div class="sp-f1-row">
        <div class="sp-f1-team-logo">${teamLogoHtml}</div>
        <div class="sp-f1-ident">
          <div class="sp-f1-name">
            <span class="sp-f1-flag">${this._logoImg(driver)}</span>
            <span>${this._esc(driver.name || "Driver")}</span>
          </div>
          <div class="sp-f1-team">${this._esc(constructor)} · Race</div>
        </div>
        <div class="sp-card-hero sp-card-hero-f1">${hero}</div>
      </div>
      ${grandPrix ? `<div class="sp-f1-gp">${this._esc(grandPrix)}${city ? ` <span class="sp-f1-city">· ${this._esc(city)}</span>` : ""}</div>` : ""}
      ${podiumHtml}
      <div class="sp-card-foot">
        ${circuit ? `<span class="sp-foot-text">${this._esc(circuit)}</span>` : ""}
        ${pills.map((p) => `<span class="sp-foot-pill">${this._esc(p)}</span>`).join("")}
      </div>`;
  },

  _parsePodium(lastPlay) {
    if (!lastPlay) return [];
    return [...String(lastPlay).matchAll(/(\d+)\.\s*([^,]+?)(?=\s*,|\s*$)/g)]
      .map((m) => ({ pos: Number(m[1]), name: m[2].replace(/\s+/g, " ").trim() }))
      .filter((x) => x.name);
  },

  _driverLastName(name) {
    if (!name) return "";
    return String(name).trim().split(/\s+/).pop().toLowerCase();
  },

  _cityFromLocation(venueOrLocation) {
    // Team Tracker joins venue · location with " · " — if present, the second half is "Abu Dhabi, United Arab Emirates"
    const parts = String(venueOrLocation).split("·").map((x) => x.trim());
    const loc = parts.length > 1 ? parts[1] : "";
    return loc.split(",")[0].trim();
  },

  _circuitFromVenue(venueOrLocation) {
    const parts = String(venueOrLocation).split("·").map((x) => x.trim());
    return parts[0] || "";
  },

  // Minimal Mercedes AMG F1 three-pointed-star fallback — used when the card has no logo URL set.
  // User can override by setting logo:"https://..." on the F1 card in opensky.json.
  _mercedesFallbackSvg() {
    return `<svg viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r="30" fill="none" stroke="#00d2be" stroke-width="3"/>
      <path d="M32 10 L34 30 L52 20 L36 32 L52 44 L34 34 L32 54 L30 34 L12 44 L28 32 L12 20 L30 30 Z" fill="#00d2be"/>
    </svg>`;
  },

  // Player profile card (e.g. Gio on Fredonia). Shows photo, bio header, last game, season + career stats.
  _renderPlayerCard(card, st) {
    const team = card.name || card.team || "";
    const teamSub = `${team}${card.sport ? " " + card.sport : ""}`.trim().toUpperCase();
    if (!st) return `<div class="sp-card-top"><span class="sp-card-title">${this._esc(team || "Player")}</span></div><div class="sp-card-empty">Loading…</div>`;
    if (st.error && !st.player) return `<div class="sp-card-top"><span class="sp-card-title">${this._esc(team || "Player")}</span></div><div class="sp-card-empty">${this._esc(st.error)}</div>`;
    if (!st.player || !st.player.player) return `<div class="sp-card-top"><span class="sp-card-title">${this._esc(team || "Player")}</span></div><div class="sp-card-empty">No data</div>`;

    const p = st.player.player;
    const season = st.player.season;
    const career = st.player.career;
    const lastGame = st.player.lastGame;

    const fullName = [p.firstName, p.lastName].filter(Boolean).join(" ");
    const subBits = [p.playerClass, p.position].filter(Boolean).join(" · ");
    // Pick a few key stats to show as big pills; fall back to whatever's available.
    const seasonPills = season ? this._pickStats(season, ["AVG", "OBP", "R", "BB", "SB"]) : [];
    const careerLine = career ? this._careerSummary(career) : "";
    const lastLabel = lastGame ? `@ ${this._esc(this._cleanOpp(lastGame.opponent))} ${this._esc(this._fmtShortDate(lastGame.date))}` : "";
    const lastPillText = lastGame && lastGame.result ? `${lastGame.result} ${this._esc(this._lastRecord(lastGame))}` : "";
    const lastLine = lastGame ? this._lastHitLine(lastGame, season) : "";

    return `
      <div class="sp-player-top">
        <div class="sp-player-photo">${p.photo ? `<img src="${this._esc(p.photo)}" alt="">` : ""}</div>
        <div class="sp-player-ident">
          <div class="sp-player-sub">${this._esc(teamSub)}${p.jersey ? ` · #${this._esc(p.jersey)}` : ""}</div>
          <div class="sp-player-name">${this._esc(fullName)}</div>
          ${subBits ? `<div class="sp-player-meta">${this._esc(subBits)}</div>` : ""}
        </div>
      </div>
      ${lastGame ? `
      <div class="sp-player-last">
        <div class="sp-player-last-head"><span class="sp-player-last-lbl">LAST GAME</span>${lastPillText ? ` <span class="sp-player-last-rec">${lastPillText}</span>` : ""}</div>
        <div class="sp-player-last-opp">${lastLabel}</div>
        ${lastLine ? `<div class="sp-player-last-line">${this._esc(lastLine)}</div>` : ""}
      </div>` : ""}
      ${season && seasonPills.length ? `
      <div class="sp-player-season">
        <div class="sp-player-season-head">${season.year} SEASON · ${season.gp} GP</div>
        <div class="sp-player-stats">
          ${seasonPills.map((s) => `<div class="sp-player-stat"><div class="sp-player-stat-v">${this._esc(s.value)}</div><div class="sp-player-stat-l">${this._esc(s.label)}</div></div>`).join("")}
        </div>
      </div>` : ""}
      ${careerLine ? `<div class="sp-player-career">Career ${this._esc(careerLine)}</div>` : ""}
    `;
  },

  _pickStats(season, wantHeaders) {
    const out = [];
    wantHeaders.forEach((h) => {
      const i = season.headers.findIndex((x) => x === h);
      if (i >= 0 && season.stats[i] !== "") out.push({ label: h, value: season.stats[i] });
    });
    return out;
  },

  _careerSummary(career) {
    const idx = (name) => career.headers.findIndex((x) => x === name);
    const pick = (name) => (idx(name) >= 0 ? career.stats[idx(name)] : "");
    const avg = pick("AVG");
    const parts = [];
    if (avg) parts.push(`${avg} AVG`);
    parts.push(`${career.gp} GP`);
    if (pick("H")) parts.push(`${pick("H")} H`);
    if (pick("RBI")) parts.push(`${pick("RBI")} RBI`);
    return parts.join(" · ");
  },

  _cleanOpp(s) { return String(s || "").replace(/\s+/g, " ").replace(/^at\s+/, "").trim(); },

  _fmtShortDate(s) {
    const m = String(s || "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (!m) return s;
    const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
    return `${months[Number(m[1]) - 1] || m[1]} ${Number(m[2])}`;
  },

  _lastRecord(lastGame) { return ""; },   // placeholder — team record isn't in the per-game row

  _lastHitLine(lastGame, season) {
    if (!season) return "";
    const cells = String(lastGame.line || "").split(" · ");
    // headers skip Date/Opponent/W/L; cells start at GS
    const idx = (name) => season.headers.findIndex((x) => x === name) - 3;
    const ab = Number(cells[idx("AB")]);
    const h = Number(cells[idx("H")]);
    if (Number.isFinite(ab) && Number.isFinite(h) && ab > 0) return `${h}-for-${ab}`;
    return "";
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
      if (!card || card.source === "sidearmPlayer") continue;   // player profile cards don't list games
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
