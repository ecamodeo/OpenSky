/* lib/sports.js — shared sports data helpers.
 *
 * Used by MMM-OpenSky-Sports (home-row cards) and MMM-OpenSky-SportsPage (full dashboard page).
 * Both talk to the same two sources: ESPN's public scoreboard, and (for college / ical custom) a
 * Home Assistant calendar entity. Everything in this file is pure/server-side (no DOM, no socket).
 */

// OpenSky league name → ESPN "sport/league" path. Kept in sync with the Header helper.
const LEAGUES = {
  nfl: "football/nfl", "college-football": "football/college-football",
  nba: "basketball/nba", wnba: "basketball/wnba", "mens-college-basketball": "basketball/mens-college-basketball",
  mlb: "baseball/mlb", nhl: "hockey/nhl", mls: "soccer/usa.1", nwsl: "soccer/usa.nwsl", epl: "soccer/eng.1",
  afl: "australian-football/afl"
};

const yyyymm = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}`;

// Live-game clock pretty-print ("13:08 - 3rd" → "Q3 · 13:08")
function fmtDetail(d) {
  let m = d.match(/^(\d+:\d+) - (\d)(?:st|nd|rd|th)$/);
  if (m) return `Q${m[2]} · ${m[1]}`;
  m = d.match(/^(\d+:\d+) - OT$/);
  if (m) return `OT · ${m[1]}`;
  m = d.match(/^End of (\d)(?:st|nd|rd|th)$/);
  if (m) return `End Q${m[1]}`;
  return d;
}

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
    home: x.homeAway === "home",
    record: (x.records && x.records[0] && x.records[0].summary) || ""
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
    venue: (c.venue && c.venue.fullName) || "",
    network: (c.broadcasts || []).flatMap((b) => b.names || [b.media?.shortName]).filter(Boolean)[0] || ""
  };
}

function pickRelevant(games) {
  if (!games.length) return null;
  const now = Date.now();
  const live = games.find((g) => g.state === "in");
  if (live) return live;
  const recent = games.filter((g) => g.state === "post" && now - g.start < 24 * 3600e3).sort((a, b) => b.start - a.start)[0];
  const upcoming = games.filter((g) => g.state === "pre" && g.start >= now).sort((a, b) => a.start - b.start)[0];
  if (recent && upcoming) return (now - recent.start < 4 * 3600e3) ? recent : upcoming;
  return recent || upcoming || null;
}

async function fetchMonth(leaguePath, team, monthDate) {
  const url = `https://site.api.espn.com/apis/site/v2/sports/${leaguePath}/scoreboard?dates=${yyyymm(monthDate)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${leaguePath})`);
  const data = await res.json();
  return (data.events || [])
    .filter((e) => (e.competitions?.[0]?.competitors || []).some((c) => c.team?.abbreviation === team))
    .map((e) => parseGame(e, team))
    .filter(Boolean);
}

const MAX_MONTHS = 8;

// Fetch next upcoming + relevant game for an ESPN team. Returns { next, upcoming[] }.
async function fetchEspnSchedule(leaguePath, team, daysAhead, upcomingCount) {
  if (!leaguePath) throw new Error("unknown league");
  if (!/^[A-Z0-9]{2,5}$/.test(team || "")) throw new Error("bad team code");
  const base = new Date();
  const all = [];
  for (let i = 0; i < MAX_MONTHS; i++) {
    const m = new Date(base.getFullYear(), base.getMonth() + i, 1);
    const games = await fetchMonth(leaguePath, team, m);
    all.push(...games);
    if (all.length >= 1 + upcomingCount) break;
  }
  const next = pickRelevant(all);
  const nowMs = Date.now();
  const upcoming = all
    .filter((g) => g.state === "pre" && g.start >= nowMs)
    .sort((a, b) => a.start - b.start)
    .slice(0, upcomingCount);
  // hide-after-days clamp
  const clampedNext = next && next.state === "pre" && next.start - nowMs > daysAhead * 86400e3 ? null : next;
  return { next: clampedNext, upcoming };
}

// Parse an HA calendar event's summary → { opp, home }. Handles "Fredonia State Baseball at Batten",
// "Baseball vs Oswego", etc.
function parseHaSummary(summary, teamName) {
  let s = String(summary || "").trim();
  s = s.replace(/\s*[—–\-]\s*\d{1,2}[:.]\d{2}\s*(?:AM|PM|am|pm)?.*$/, "")
       .replace(/\s+(at|@)\s+\d.*$/i, "")
       .replace(/\s*\(.*\)\s*$/, "")
       .trim();
  const m = s.match(/\s+(@|at|vs\.?)\s+(.+)$/i);
  if (m) {
    const home = !/^(?:@|at)$/i.test(m[1]);
    return { opp: m[2].trim() || "Opponent", home };
  }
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
  const end = Date.parse(endRaw) || start + 3 * 3600e3;
  if (!Number.isFinite(start)) return null;
  const now = Date.now();
  if (now > end) return null;
  const { opp, home } = parseHaSummary(ev.summary, card.name);
  return {
    start,
    state: (now >= start && now <= end) ? "in" : "pre",
    detail: "",
    us: { abbr: card.team || "US", name: card.name || "", logo: card.logo || "", score: "", winner: false, home, record: "" },
    them: { abbr: card.opponentAbbr || opp.slice(0, 3).toUpperCase(), name: opp, logo: "", score: "", winner: false, home: !home, record: "" },
    home,
    venue: ev.location || "",
    network: ""
  };
}

async function fetchHaSchedule(entity, card, daysAhead, upcomingCount, { secret }) {
  const url = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
  const token = secret("homeassistant.token");
  if (!url || !token) throw new Error("Home Assistant isn't set up — add homeassistant.url and homeassistant.token to secrets.json");
  const start = new Date(Date.now() - 4 * 3600e3).toISOString();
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
  const next = games.find((g) => g.state === "in") || games[0] || null;
  const upcoming = games.filter((g) => g.state === "pre").slice(0, upcomingCount);
  // Enrich opponent logos (manual override wins; else Sidearm RSS)
  const enrichLogo = async (g) => {
    if (!g || g.them.logo) return;
    let logo = null;
    if (card.opponentLogos && typeof card.opponentLogos === "object") {
      const overrides = new Map(Object.entries(card.opponentLogos).filter(([k, v]) => k && v));
      logo = findLogo(overrides, g.them.name) || findLogo(overrides, g.them.abbr);
    }
    if (!logo && card.opponentLogoFeed) {
      try {
        const rssMap = await getOpponentLogos(card.opponentLogoFeed);
        logo = findLogo(rssMap, g.them.name) || findLogo(rssMap, g.them.abbr);
      } catch (e) { /* non-fatal */ }
    }
    if (logo) g.them.logo = logo;
  };
  await enrichLogo(next);
  await Promise.all(upcoming.map(enrichLogo));
  return { next, upcoming };
}

const LOGOS_TTL_MS = 60 * 60 * 1000;
const _logoCache = new Map();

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

module.exports = {
  LEAGUES, fmtDetail, parseGame, pickRelevant,
  fetchEspnSchedule, fetchHaSchedule,
  parseHaSummary, parseSidearmLogos, findLogo, getOpponentLogos
};
