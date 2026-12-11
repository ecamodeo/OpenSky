/* MMM-OpenSky-Sports node helper
 *   SPORTS_FETCH { key, league, team, daysAhead } → SPORTS_RESULT { key, game | null, error? }
 *
 * Asks ESPN's public scoreboard for the current (and if needed next) month in one call each, picks the most relevant
 * game for `team`: a live game, else a final from the last 24h, else the next upcoming. Same free API the Header's
 * sports pill uses — no key, unofficial (can change). ESPN refuses browser-origin requests so this runs on the server.
 */
const NodeHelper = require("node_helper");

// OpenSky league name → ESPN "sport/league" path (kept in sync with modules/MMM-OpenSky-Header/node_helper.js)
const LEAGUES = {
  nfl: "football/nfl", "college-football": "football/college-football",
  nba: "basketball/nba", wnba: "basketball/wnba", "mens-college-basketball": "basketball/mens-college-basketball",
  mlb: "baseball/mlb", nhl: "hockey/nhl", mls: "soccer/usa.1", nwsl: "soccer/usa.nwsl", epl: "soccer/eng.1",
  afl: "australian-football/afl"
};

const yyyymm = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}`;

function parseGame(ev, team) {
  const c = ev && ev.competitions && ev.competitions[0];
  if (!c || !Array.isArray(c.competitors) || c.competitors.length < 2) return null;
  const st = c.status || {};
  const side = (x) => ({
    abbr: x.team?.abbreviation || "?",
    name: x.team?.shortDisplayName || x.team?.abbreviation || "Opponent",
    logo: x.team?.logo || "",
    score: x.score == null || x.score === "" ? "" : String(typeof x.score === "object" ? x.score.displayValue : x.score),
    winner: !!x.winner,
    home: x.homeAway === "home"
  });
  const comps = c.competitors.map(side);
  const us = comps.find((x) => x.abbr === team);
  const them = comps.find((x) => x.abbr !== team);
  const start = Date.parse(ev.date);
  if (!us || !them || !Number.isFinite(start)) return null;
  const name = String(st.type?.name || "");
  const off = /POSTPONED|CANCELED|CANCELLED|SUSPENDED|FORFEIT/.test(name);
  return {
    start,
    state: off ? "off" : (st.type?.state || "pre"),
    detail: fmtDetail(st.type?.shortDetail || ""),
    us, them, home: us.home,
    network: (c.broadcasts || []).flatMap((b) => b.names || [b.media?.shortName]).filter(Boolean)[0] || ""
  };
}

// Same formatter the Header uses for live-game clock ("13:08 - 3rd" → "Q3 · 13:08")
function fmtDetail(d) {
  let m = d.match(/^(\d+:\d+) - (\d)(?:st|nd|rd|th)$/);
  if (m) return `Q${m[2]} · ${m[1]}`;
  m = d.match(/^(\d+:\d+) - OT$/);
  if (m) return `OT · ${m[1]}`;
  m = d.match(/^End of (\d)(?:st|nd|rd|th)$/);
  if (m) return `End Q${m[1]}`;
  return d;
}

// From a list of this team's games, pick the one most worth showing (live > just-finished > next upcoming).
function pickRelevant(games) {
  if (!games.length) return null;
  const now = Date.now();
  const live = games.find((g) => g.state === "in");
  if (live) return live;
  const recent = games.filter((g) => g.state === "post" && now - g.start < 24 * 3600e3).sort((a, b) => b.start - a.start)[0];
  const upcoming = games.filter((g) => g.state === "pre" && g.start >= now).sort((a, b) => a.start - b.start)[0];
  // A recent final AND an upcoming: prefer the upcoming unless the game ended less than ~4h ago (people are still talking about it).
  if (recent && upcoming) return (now - recent.start < 4 * 3600e3) ? recent : upcoming;
  return recent || upcoming || null;
}

async function fetchMonth(path, team, monthDate) {
  const url = `https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${yyyymm(monthDate)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${path})`);
  const data = await res.json();
  return (data.events || [])
    .filter((e) => (e.competitions?.[0]?.competitors || []).some((c) => c.team?.abbreviation === team))
    .map((e) => parseGame(e, team))
    .filter(Boolean);
}

// How far ahead to walk, one month at a time, before giving up. 8 covers an MLB spring opener in the dead of winter.
const MAX_MONTHS = 8;

module.exports = NodeHelper.create({
  async socketNotificationReceived(n, p) {
    if (n !== "SPORTS_FETCH" || !p || !p.key) return;
    const path = LEAGUES[p.league];
    if (!path) {
      return this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: null, error: `unknown league "${p.league}"` });
    }
    if (!/^[A-Z0-9]{2,5}$/.test(p.team || "")) {
      return this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: null, error: "bad team code" });
    }
    try {
      // Walk month-by-month until we find a relevant game (live > recent-final > next-upcoming) or run out.
      const base = new Date();
      let found = null;
      for (let i = 0; i < MAX_MONTHS && !found; i++) {
        const m = new Date(base.getFullYear(), base.getMonth() + i, 1);
        const games = await fetchMonth(path, p.team, m);
        if (games.length) found = pickRelevant(games);
      }
      // Hide-after-days: an upcoming game further out than the window still counts as "no relevant game".
      const daysAhead = Math.max(1, Math.min(400, Number(p.daysAhead) || 30));
      if (found && found.state === "pre" && found.start - Date.now() > daysAhead * 86400e3) found = null;
      this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: found });
    } catch (e) {
      this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: null, error: e.message });
    }
  }
});
