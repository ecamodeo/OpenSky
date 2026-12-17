/* MMM-OpenSky-Sports — the bottom row of cards on the Home page: one card per team the family follows.
 * Each card: team logo, small label (SUN / TOMORROW / FEB / LIVE…), big hero (time or score or date), context line
 * (@ or vs opponent · channel), opponent logo on the right. Thin team-color bar down the left of the card.
 *
 * Settings (opensky.json → sports):
 *   { "cards": [ { "league": "nfl", "team": "BUF", "name": "Bills", "color": "#00338d" },
 *                { "league": "nhl", "team": "BUF", "name": "Sabres", "color": "#002654" } ],
 *     "refreshMinutes": 5,       // how often to poll each card (live games always poll every minute)
 *     "hideAfterDays": 30 }      // hide a card if its team has no game in the next this many days
 *
 * Data: ESPN's public scoreboard, fetched by the node helper (SPORTS_FETCH → SPORTS_RESULT). Same free API
 * the Header's sports pill already uses — no key. A card hides automatically outside its season.
 */
Module.register("MMM-OpenSky-Sports", {
  defaults: {
    cards: [],
    refreshMinutes: 5,
    hideAfterDays: 30
  },

  getStyles() { return ["MMM-OpenSky-Sports.css"]; },

  start() {
    this.state = new Map();      // cardKey (league:team or entity) → { game, error, lastAt }
    this._timers = new Map();
    this.config.cards.forEach((c, i) => this._pollCard(c, i));
  },

  _cardKey(c) {
    if (c.entity && String(c.entity).startsWith("sensor.")) return `tt:${c.entity}`;
    if (c.source === "haCalendar") return `ha:${c.entity}`;
    return `espn:${c.league}:${String(c.team || "").toUpperCase()}`;
  },

  _pollCard(card, i) {
    const key = this._cardKey(card);
    clearTimeout(this._timers.get(key));
    if (card.entity && String(card.entity).startsWith("sensor.")) {
      this.sendSocketNotification("SPORTS_FETCH", {
        key, entity: card.entity, daysAhead: this.config.hideAfterDays
      });
    } else if (card.source === "haCalendar" && card.entity) {
      this.sendSocketNotification("SPORTS_FETCH", {
        key, source: "haCalendar", entity: card.entity,
        team: String(card.team || "").toUpperCase(), name: card.name || "", logo: card.logo || "",
        opponentAbbr: card.opponentAbbr || "",
        opponentLogoFeed: card.opponentLogoFeed || "",
        opponentLogoSchedule: card.opponentLogoSchedule || "",
        opponentLogos: card.opponentLogos || null,
        daysAhead: this.config.hideAfterDays
      });
    } else if (card.league && card.team) {
      this.sendSocketNotification("SPORTS_FETCH", {
        key, league: card.league, team: String(card.team).toUpperCase(), daysAhead: this.config.hideAfterDays
      });
    }
    // Live games poll every minute; otherwise use refreshMinutes
    const st = this.state.get(key);
    const live = st && st.game && st.game.state === "in";
    const next = (live ? 1 : Math.max(1, this.config.refreshMinutes)) * 60 * 1000;
    this._timers.set(key, setTimeout(() => this._pollCard(card, i), next));
  },

  socketNotificationReceived(n, p) {
    if (n !== "SPORTS_RESULT" || !p || !p.key) return;
    this.state.set(p.key, { game: p.game || null, error: p.error || null, lastAt: Date.now() });
    this.updateDom(0);
  },

  getDom() {
    const root = document.createElement("div");
    root.className = "sports-root";
    const visible = this.config.cards.filter((c) => {
      const s = this.state.get(this._cardKey(c));
      if (c.alwaysShow) return true;
      if (!s) return true;                       // not fetched yet — show so we don't flash hidden
      if (s.error) return true;                  // show the error so it's fixable
      return !!s.game;                           // ESPN: hide if no game in window
    });
    if (!visible.length) { root.hidden = true; return root; }
    // tell the grid how many cards to expect
    root.style.setProperty("--sports-n", visible.length);
    visible.forEach((card) => root.appendChild(this._renderCard(card)));
    return root;
  },

  _renderCard(card) {
    const key = this._cardKey(card);
    const s = this.state.get(key) || {};
    const game = s.game;
    const color = card.color || this._defaultColor(card) || "#9ca3af";
    const el = document.createElement("section");
    el.className = "sports-card";
    if (!game) el.classList.add("sports-no-opp");   // no opponent slot → CSS widens the info column
    el.style.setProperty("--team-color", color);
    el.appendChild(this._logo(game ? game.us : { logo: card.logo, abbr: card.team, name: card.name }));
    el.appendChild(this._info(card, game, s));
    if (game) el.appendChild(this._logo(game.them));
    return el;
  },

  _logo(side) {
    const span = document.createElement("span");
    span.className = "sports-logo";
    if (side && side.logo) {
      const img = document.createElement("img");
      img.src = side.logo;
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.onerror = () => { img.remove(); span.classList.add("text"); span.textContent = this._initials(side); };
      span.appendChild(img);
    } else {
      span.classList.add("text");
      span.textContent = this._initials(side);
    }
    return span;
  },

  // Two letters for a logo-less team: first letter of each of the first two words (Virginia Beach → VB,
  // Buffalo State → BS), otherwise first two letters of the name (Batten → BA). Falls back to the abbr.
  _initials(side) {
    const name = String(side && side.name || "").trim();
    if (name) {
      const parts = name.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      return name.slice(0, 2).toUpperCase();
    }
    return String(side && side.abbr || "").slice(0, 2).toUpperCase();
  },

  _info(card, game, state) {
    const info = document.createElement("div");
    info.className = "sports-info";
    if (!game) {
      // no game in the window → hidden by filter, but keep a safety message for alwaysShow cards
      info.innerHTML = `<div class="sports-label">${this._esc(card.name || card.team || "")}</div>
        <div class="sports-hero sports-empty">${state && state.error ? "Can't load" : "No games scheduled"}</div>
        <div class="sports-ctx">${state && state.error ? this._esc(state.error) : "Off-season"}</div>`;
      return info;
    }
    const { label, hero, ctx, cls } = this._textsFor(game, card);
    info.innerHTML = `<div class="sports-label${cls === "live" ? " sports-live-label" : ""}">${this._esc(label)}</div>
      <div class="sports-hero${cls === "live" ? " sports-live-score" : ""}">${hero}</div>
      <div class="sports-ctx">${ctx}</div>`;
    return info;
  },

  _textsFor(g, card) {
    const start = new Date(g.start);
    const now = new Date();
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
    const vsOrAt = g.home ? "vs" : "@";
    const opp = this._esc(g.them.name || g.them.abbr);
    const net = g.network ? ` <span class="sports-dot">·</span><span class="sports-ch">${this._esc(g.network)}</span>` : "";
    if (g.state === "in") {
      // LIVE: hero is the score — unless we have no score (haCalendar: just an event window), then say "In progress"
      const haveScore = String(g.us.score || "") !== "" || String(g.them.score || "") !== "";
      if (!haveScore) {
        return { cls: "live", label: "Live", hero: "In progress", ctx: `${vsOrAt} ${opp}${net}` };
      }
      const usScore = this._esc(g.us.score || "0");
      const themScore = this._esc(g.them.score || "0");
      return {
        cls: "live",
        label: g.detail ? `Live · ${this._esc(g.detail)}` : "Live",
        hero: `<span class="us">${usScore}</span><span class="sep">–</span><span>${themScore}</span>`,
        ctx: `${vsOrAt} ${opp}${net}`
      };
    }
    if (g.state === "post") {
      // FINAL: hero is the score with a "Final" label
      const result = g.us.winner ? "W" : g.them.winner ? "L" : "T";
      return {
        cls: "final",
        label: "Final",
        hero: `<span class="us">${this._esc(g.us.score || "0")}</span><span class="sep">–</span><span>${this._esc(g.them.score || "0")}</span>`,
        ctx: `${result} ${vsOrAt} ${opp}${net}`
      };
    }
    // UPCOMING: hero is the time if soon, otherwise the date
    const timeStr = start.toLocaleTimeString(this._locale(), { hour: "numeric", minute: "2-digit" });
    if (sameDay(start, now)) {
      return { cls: "upcoming", label: "Today", hero: this._esc(timeStr), ctx: `${vsOrAt} ${opp}${net}` };
    }
    if (sameDay(start, tomorrow)) {
      return { cls: "upcoming", label: "Tomorrow", hero: this._esc(timeStr), ctx: `${vsOrAt} ${opp}${net}` };
    }
    const daysOut = Math.round((start - now) / 86400000);
    if (daysOut <= 6) {
      const dayName = start.toLocaleDateString(this._locale(), { weekday: "short" });
      return { cls: "upcoming", label: dayName, hero: this._esc(timeStr), ctx: `${vsOrAt} ${opp}${net}` };
    }
    // Far-out: label is the month, hero is the day
    const month = start.toLocaleDateString(this._locale(), { month: "short" });
    return { cls: "upcoming", label: month, hero: String(start.getDate()), ctx: `${vsOrAt} ${opp}` };
  },

  _locale() {
    return (window.config && window.config.locale) || "en-US";
  },

  _defaultColor(card) {
    // Hand-picked team colors; override in opensky.json with `color: "#..."`
    const key = `${card.league || ""}:${String(card.team || "").toUpperCase()}`;
    return {
      "nfl:BUF": "#00338d",     "nhl:BUF": "#002654",     "mlb:BOS": "#bd3039",
      "nfl:NE": "#002244",      "mls:NE": "#c63323",      "nba:BOS": "#007a33"
    }[key];
  },

  _esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
  }
});
