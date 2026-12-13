/* MMM-OpenSky-Sports node helper
 *   SPORTS_FETCH { key, source, ... } → SPORTS_RESULT { key, game | null, error? }
 *
 * Two data sources:
 *   source "espn" (default): ESPN's public scoreboard for an NFL/NHL/MLB/… team. Same free API the Header's sports
 *     pill uses — no key, unofficial. ESPN refuses browser-origin requests so this runs on the server.
 *   source "haCalendar": a Home Assistant calendar entity (e.g. an iCal feed HA subscribes to). No scores, so we
 *     only emit upcoming games (plus "in-progress" when now is between start and end), and skip finished ones.
 *     HA address + long-lived token live in secrets.json → homeassistant.url / homeassistant.token.
 */
const path = require("path");
const NodeHelper = require("node_helper");
const { secret } = require(path.join(global.root_path, "modules", "opensky-lib", "secrets.js"));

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

// Parse an HA calendar event's summary → opponent + home/away. Real-world Fredonia events look like
//   "Fredonia State Baseball at Batten"       (we are at the opponent's venue)
//   "Fredonia State Baseball vs Oswego State" (home)
//   "Baseball at Geneseo"                     (short form — team name omitted)
// The team name in the summary ("Fredonia State") often has more words than card.name ("Fredonia"), so a
// leading-prefix strip misses. Instead we look for " at " / " vs " ANYWHERE in the summary: whatever's
// after it is the opponent, whatever's before is "us" (we know who us is from card config).
function parseHaSummary(summary, teamName) {
  let s = String(summary || "").trim();
  // Strip trailing noise that might contain its own "at"/"vs" ("— 1:00 PM", " at 11:00 AM", "(DH)") first
  s = s.replace(/\s*[—–\-]\s*\d{1,2}[:.]\d{2}\s*(?:AM|PM|am|pm)?.*$/, "")
       .replace(/\s+(at|@)\s+\d.*$/i, "")
       .replace(/\s*\(.*\)\s*$/, "")
       .trim();
  // Find a separator anywhere — @/at = away, vs/vs. = home
  const m = s.match(/\s+(@|at|vs\.?)\s+(.+)$/i);
  if (m) {
    const home = !/^(?:@|at)$/i.test(m[1]);
    return { opp: m[2].trim() || "Opponent", home };
  }
  // No separator at all — strip a leading team-name/sport word and treat whatever's left as opponent
  const strip = [teamName, "Baseball", "Softball", "Football", "Hockey", "Basketball", "Soccer", "Volleyball", "Lacrosse"].filter(Boolean);
  for (const w of strip) {
    const re = new RegExp(`^\\s*${w.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b[\\s:·\\-]*`, "i");
    s = s.replace(re, "");
  }
  return { opp: s.trim() || "Opponent", home: true };
}

function haEventToGame(ev, card) {
  const startRaw = ev.start?.dateTime || ev.start?.date || ev.start;
  const endRaw = ev.end?.dateTime || ev.end?.date || ev.end;
  const start = Date.parse(startRaw);
  const end = Date.parse(endRaw) || start + 3 * 3600e3; // all-day: assume 3h window
  if (!Number.isFinite(start)) return null;
  const now = Date.now();
  if (now > end) return null;                                 // finished; no scores, nothing to show
  const { opp, home } = parseHaSummary(ev.summary, card.name);
  // Match the ESPN game shape so the renderer doesn't need to care which source it came from
  return {
    start,
    state: (now >= start && now <= end) ? "in" : "pre",
    detail: "",
    us: { abbr: card.team || "US", name: card.name || "", logo: card.logo || "", score: "", winner: false, home },
    them: { abbr: card.opponentAbbr || opp.slice(0, 3).toUpperCase(), name: opp, logo: "", score: "", winner: false, home: !home },
    home,
    network: ev.location || ""
  };
}

async function fetchHaCalendar(entity, card, daysAhead) {
  const url = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
  const token = secret("homeassistant.token");
  if (!url || !token) throw new Error("Home Assistant isn't set up — add homeassistant.url and homeassistant.token to secrets.json");
  const start = new Date(Date.now() - 4 * 3600e3).toISOString();           // include anything that started up to 4h ago
  // A calendar only holds what's been published, so "next game" is meaningful even in off-season (a college team's
  // spring opener in February shouldn't vanish in December). Walk up to a year — hideAfterDays is really an
  // ESPN-era knob (ESPN returns schedules a year out and we don't want a stale row in the dead of winter).
  const window = Math.max(daysAhead, 365);
  const end = new Date(Date.now() + window * 86400e3).toISOString();
  const api = `${url}/api/calendars/${encodeURIComponent(entity)}?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`;
  const res = await fetch(api, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20000) });
  if (res.status === 401 || res.status === 403) throw new Error("Home Assistant refused the token — check homeassistant.token in secrets.json");
  if (res.status === 404) throw new Error(`Home Assistant has no calendar "${entity}"`);
  if (!res.ok) throw new Error(`HA HTTP ${res.status}`);
  const events = await res.json();
  if (!Array.isArray(events)) throw new Error("HA calendar returned a non-array response");
  const games = events.map((ev) => haEventToGame(ev, card)).filter(Boolean).sort((a, b) => a.start - b.start);
  // Prefer an in-progress one, else the soonest upcoming
  const chosen = games.find((g) => g.state === "in") || games[0] || null;
  // Enrich the opponent with its logo. HA's calendar API carries none, so we look them up from either a
  // Sidearm-style RSS (covers most opponents automatically) or a per-card manual map (for opponents the
  // feed doesn't have and typo-aliases). Manual map wins — it's the user's intentional override.
  if (chosen) {
    let logo = null;
    if (card.opponentLogos && typeof card.opponentLogos === "object") {
      const overrides = new Map(Object.entries(card.opponentLogos).filter(([k, v]) => k && v));
      logo = findLogo(overrides, chosen.them.name) || findLogo(overrides, chosen.them.abbr);
    }
    if (!logo && card.opponentLogoFeed) {
      try {
        const rssMap = await getOpponentLogos(card.opponentLogoFeed);
        logo = findLogo(rssMap, chosen.them.name) || findLogo(rssMap, chosen.them.abbr);
      } catch (e) {
        console.warn(`[sports] opponent-logo feed fetch failed: ${e.message}`);
      }
    }
    if (logo) chosen.them.logo = logo;
  }
  return chosen;
}

// Opponent-logo map cache: one entry per feed URL, refreshed every hour. Keyed-by-URL so a user with
// several HA calendars (baseball, softball, …) can point each at its own Sidearm sport feed.
const LOGOS_TTL_MS = 60 * 60 * 1000;
const _logoCache = new Map();   // url → { map: Map<string,string>, at: number }

async function getOpponentLogos(feedUrl) {
  const hit = _logoCache.get(feedUrl);
  if (hit && Date.now() - hit.at < LOGOS_TTL_MS) return hit.map;
  const res = await fetch(feedUrl, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`opponent-logo feed HTTP ${res.status}`);
  const xml = await res.text();
  const map = parseSidearmLogos(xml);
  _logoCache.set(feedUrl, { map, at: Date.now() });
  return map;
}

// Pull every <item>…<s:opponent>X</s:opponent>…<s:opponentlogo>Y</s:opponentlogo>…</item> pair out of a
// Sidearm calendar RSS. A ~30-game feed is ~27KB — fast enough that a hand-rolled regex beats pulling in
// an XML lib. Empty opponentlogo entries are skipped (common for the first few games of the season
// before an opponent's logo has been uploaded).
function parseSidearmLogos(xml) {
  const map = new Map();
  const itemRe = /<item\b[\s\S]*?<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml))) {
    const block = m[0];
    const opp = (block.match(/<s:opponent>([\s\S]*?)<\/s:opponent>/) || [])[1];
    const logo = (block.match(/<s:opponentlogo>([\s\S]*?)<\/s:opponentlogo>/) || [])[1];
    const name = (opp || "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
    const url = (logo || "").trim();
    if (name && url && !map.has(name)) map.set(name, url);
  }
  return map;
}

// Look up a name with progressively more forgiving matching: exact → case-insensitive → whitespace +
// punctuation stripped. Handles minor spelling drift ("William Peace" vs "Willlam Peace") only when the
// user has set up an alias themselves; a straight typo-tolerance match would be too eager.
function findLogo(map, name) {
  const n = String(name || "").trim();
  if (!n) return null;
  if (map.has(n)) return map.get(n);
  const lc = n.toLowerCase();
  for (const [k, v] of map) if (k.toLowerCase() === lc) return v;
  const strip = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const nn = strip(n);
  for (const [k, v] of map) if (strip(k) === nn) return v;
  return null;
}

module.exports = NodeHelper.create({
  async socketNotificationReceived(n, p) {
    if (n !== "SPORTS_FETCH" || !p || !p.key) return;
    try {
      const daysAhead = Math.max(1, Math.min(400, Number(p.daysAhead) || 30));
      let found = null;
      if (p.source === "haCalendar") {
        if (!p.entity) throw new Error("haCalendar card has no entity");
        found = await fetchHaCalendar(p.entity, { team: p.team, name: p.name, logo: p.logo, opponentAbbr: p.opponentAbbr, opponentLogoFeed: p.opponentLogoFeed, opponentLogos: p.opponentLogos }, daysAhead);
      } else {
        const leaguePath = LEAGUES[p.league];
        if (!leaguePath) throw new Error(`unknown league "${p.league}"`);
        if (!/^[A-Z0-9]{2,5}$/.test(p.team || "")) throw new Error("bad team code");
        // Walk month-by-month until we find a relevant game (live > recent-final > next-upcoming) or run out.
        const base = new Date();
        for (let i = 0; i < MAX_MONTHS && !found; i++) {
          const m = new Date(base.getFullYear(), base.getMonth() + i, 1);
          const games = await fetchMonth(leaguePath, p.team, m);
          if (games.length) found = pickRelevant(games);
        }
        // Hide-after-days: an upcoming game further out than the window still counts as "no relevant game".
        if (found && found.state === "pre" && found.start - Date.now() > daysAhead * 86400e3) found = null;
      }
      this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: found });
    } catch (e) {
      this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: null, error: e.message });
    }
  }
});
