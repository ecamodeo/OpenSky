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

// Parse an HA calendar event's summary → { opp, home }. Handles two conventions:
//  * College / custom iCal:   "Fredonia State Baseball at Batten"  (us-first)
//  * Team Tracker calendars:  "Chicago Bears at Buffalo Bills"     (away-first, us on either side)
// When we know our team's name/abbr, pick the side it appears on; otherwise fall back to us-first.
function parseHaSummary(summary, teamName, teamAbbr) {
  let s = String(summary || "").trim();
  s = s.replace(/\s*[—–\-]\s*\d{1,2}[:.]\d{2}\s*(?:AM|PM|am|pm)?.*$/, "")
       .replace(/\s*\(.*\)\s*$/, "")
       .trim();
  const m = s.match(/^(.+?)\s+(@|at|vs\.?)\s+(.+)$/i);
  if (m) {
    const left = m[1].trim();
    const sep = m[2];
    const right = m[3].trim();
    const sepIsAt = /^(?:@|at)$/i.test(sep);
    const needles = [teamName, teamAbbr].filter(Boolean).map((n) => String(n).toLowerCase());
    const leftHit = needles.length && needles.some((n) => left.toLowerCase().includes(n));
    const rightHit = needles.length && needles.some((n) => right.toLowerCase().includes(n));
    if (rightHit && !leftHit) return { opp: left, home: sepIsAt };     // "X at Us" → we're home
    if (leftHit && !rightHit) return { opp: right, home: !sepIsAt };   // "Us at X" → we're away (if at)
    // Fallback: legacy us-first assumption
    return { opp: right, home: !sepIsAt };
  }
  const strip = [teamName, "Baseball", "Softball", "Football", "Hockey", "Basketball", "Soccer", "Volleyball", "Lacrosse"].filter(Boolean);
  for (const w of strip) {
    const re = new RegExp(`^\\s*${w.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\b[\\s:·\\-]*`, "i");
    s = s.replace(re, "");
  }
  return { opp: s.trim() || "Opponent", home: true };
}

// Pull the TV network out of a calendar event description (Team Tracker calendars embed it as
// "Watch the game on CBS"). Returns "" if nothing recognizable.
function extractNetwork(description) {
  if (!description) return "";
  const m = String(description).match(/(?:Watch(?:ing)?(?: the game)? on|TV:?|Broadcast(?:ing)?:?)\s+([A-Z][A-Za-z0-9+\-/.]+)/);
  return m ? m[1] : "";
}

function haEventToGame(ev, card) {
  const startRaw = ev.start?.dateTime || ev.start?.date || ev.start;
  const endRaw = ev.end?.dateTime || ev.end?.date || ev.end;
  const start = Date.parse(startRaw);
  const end = Date.parse(endRaw) || start + 3 * 3600e3;
  if (!Number.isFinite(start)) return null;
  const now = Date.now();
  if (now > end) return null;
  const { opp, home } = parseHaSummary(ev.summary, card.name, card.team);
  return {
    start,
    state: (now >= start && now <= end) ? "in" : "pre",
    detail: "",
    us: { abbr: card.team || "US", name: card.name || "", logo: card.logo || "", score: "", winner: false, home, record: "" },
    them: { abbr: card.opponentAbbr || opp.slice(0, 3).toUpperCase(), name: opp, logo: "", score: "", winner: false, home: !home, record: "" },
    home,
    venue: ev.location || "",
    network: extractNetwork(ev.description)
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
  // Enrich opponent logos. Priority: manual override > Sidearm schedule PAGE > Sidearm RSS feed.
  // Schedule page has way more coverage than RSS (RSS leaves most non-conference logos empty).
  const enrichLogo = async (g) => {
    if (!g || g.them.logo) return;
    let logo = null;
    if (card.opponentLogos && typeof card.opponentLogos === "object") {
      const overrides = new Map(Object.entries(card.opponentLogos).filter(([k, v]) => k && v));
      logo = findLogo(overrides, g.them.name) || findLogo(overrides, g.them.abbr);
    }
    if (!logo && card.opponentLogoSchedule) {
      try {
        const schedMap = await getScheduleLogos(card.opponentLogoSchedule);
        logo = findLogo(schedMap, g.them.name) || findLogo(schedMap, g.them.abbr);
      } catch (e) { /* non-fatal */ }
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

// Pull opponent → logo pairs from a Sidearm schedule PAGE (HTML, not RSS). Sidearm's RSS leaves
// <s:opponentlogo> empty for most non-conference opponents; the schedule page has them as lazy-load
// images (data-src). That covers way more of the slate. Relative URLs get resolved against pageUrl.
async function getScheduleLogos(pageUrl) {
  const hit = _logoCache.get(pageUrl);
  if (hit && Date.now() - hit.at < LOGOS_TTL_MS) return hit.map;
  const res = await fetch(pageUrl, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`schedule page HTTP ${res.status}`);
  const html = await res.text();
  const map = parseSidearmScheduleLogos(html, pageUrl);
  _logoCache.set(pageUrl, { map, at: Date.now() });
  return map;
}

function parseSidearmScheduleLogos(html, pageUrl) {
  const map = new Map();
  const origin = (() => { try { return new URL(pageUrl).origin; } catch (e) { return ""; } })();
  // Each game block starts with the sidearm-schedule-game class; split and walk pairs
  const blocks = String(html).split(/sidearm-schedule-game["\s]/);
  for (let i = 1; i < blocks.length; i++) {
    const g = blocks[i];
    const logoM = g.match(/opponent-logo[^>]*>\s*<img[^>]*(?:data-src|src)="([^"]+)"/);
    const nameM = g.match(/opponent-name[^>]*>\s*(?:<a[^>]*>)?\s*([^<\n]+)/);
    if (!nameM) continue;
    const name = nameM[1].replace(/\s+/g, " ").trim();
    if (!name) continue;
    let logo = logoM ? logoM[1] : "";
    if (!logo) continue;
    if (logo.startsWith("/")) logo = origin + logo;
    if (!map.has(name)) map.set(name, logo);
  }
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

// Fetch a Team Tracker (HACS) sensor entity and convert it to the standard { start, state, us, them, …}
// shape. Team Tracker gives us ONE game per sensor (the most relevant), plus live clock + record + venue,
// so this returns { next, upcoming: [] }. Pair with a calendar.* entity to populate the Coming Up rail.
async function fetchTeamTrackerSensor(entity, { secret }) {
  const url = String(secret("homeassistant.url") || "").replace(/\/+$/, "");
  const token = secret("homeassistant.token");
  if (!url || !token) throw new Error("Home Assistant isn't set up — add homeassistant.url and homeassistant.token to secrets.json");
  const res = await fetch(`${url}/api/states/${encodeURIComponent(entity)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000)
  });
  if (res.status === 401 || res.status === 403) throw new Error("Home Assistant refused the token");
  if (res.status === 404) throw new Error(`Home Assistant has no sensor "${entity}"`);
  if (!res.ok) throw new Error(`HA HTTP ${res.status}`);
  const data = await res.json();
  const a = data.attributes || {};
  const stateRaw = String(data.state || "").toUpperCase();
  const state = ({ PRE: "pre", IN: "in", POST: "post", BYE: "off", NOT_FOUND: null })[stateRaw];
  const start = Date.parse(a.date);
  if (state === null || !Number.isFinite(start)) return { next: null, upcoming: [], meta: a };
  const home = a.team_homeaway === "home";
  const us = {
    abbr: a.team_abbr || "",
    name: a.team_name || a.team_long_name || "",
    logo: a.team_logo || "",
    score: a.team_score != null ? String(a.team_score) : "",
    winner: a.team_winner === true,
    home,
    record: a.team_record || ""
  };
  const them = {
    abbr: a.opponent_abbr || "",
    name: a.opponent_name || a.opponent_long_name || "",
    logo: a.opponent_logo || "",
    score: a.opponent_score != null ? String(a.opponent_score) : "",
    winner: a.opponent_winner === true,
    home: !home,
    record: a.opponent_record || ""
  };
  // Live-game detail: pick the fields that apply to this sport (football: quarter+clock, baseball: inning)
  let detail = "";
  if (state === "in") {
    if (a.quarter && Number(a.quarter) > 0) {
      detail = `Q${a.quarter}${a.clock ? ` · ${a.clock}` : ""}`;
    } else if (a.inning) {
      detail = `Inn ${a.inning}`;
    } else if (a.clock && !/^\d{1,2}\/\d{1,2}/.test(String(a.clock))) {
      // skip pre-game clock strings like "12/19 - 8:20 PM EST"
      detail = String(a.clock);
    }
  }
  const venueParts = [a.venue, a.location].filter(Boolean);
  const venue = venueParts.length ? venueParts.join(" · ") : "";
  const league = String(a.league || "").toUpperCase();
  // Pass the extra Team Tracker fields through so the renderer can show full team names,
  // the league crest, and the over/under alongside the spread.
  us.longName = a.team_long_name || us.name;
  them.longName = a.opponent_long_name || them.name;
  const next = {
    start, state, detail, us, them, home, venue,
    network: a.tv_network || "", odds: a.odds || "",
    overunder: a.overunder ? `O/U ${a.overunder}` : "",
    league, leagueLogo: a.league_logo || "",
    teamName: us.name,
    eventName: a.event_name || "",
    eventUrl: a.event_url || "",
    clock: a.clock || "",   // pre-game: "12/18 - 7:30 PM EST"; live: "11:42" etc.
    lastPlay: a.last_play || "",   // F1: top-10 finish list (comma-separated "1. M. Verstappen,  2. O. Piastri, …")
    laps: Number.isFinite(Number(a.team_total_shots)) ? Number(a.team_total_shots) : null   // F1: race lap count
  };
  return { next, upcoming: [], meta: a };
}

// Fetch + parse a Sidearm athletics roster page (bio + stats). Returns a profile:
//   { player: { firstName, lastName, jersey, position, playerClass, hometown, photo },
//     season: { year, gp, line, stats[], headers[] }   // current season totals
//     career: { gp, line, stats[], headers[] }         // summed across available seasons
//     lastGame:  { date, opponent, line }              // last row of latest season
//   }
async function fetchSidearmPlayer(pageUrl) {
  const res = await fetch(pageUrl, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Sidearm bio page HTTP ${res.status}`);
  const html = await res.text();
  const origin = (() => { try { return new URL(pageUrl).origin; } catch (e) { return ""; } })();
  const absolute = (u) => (u && u.startsWith("/")) ? origin + u : u;

  const player = {
    firstName: (html.match(/sidearm-roster-player-first-name"[^>]*>([^<]+)/) || [])[1]?.trim() || "",
    lastName:  (html.match(/sidearm-roster-player-last-name"[^>]*>([^<]+)/)  || [])[1]?.trim() || "",
    jersey:    ((html.match(/sidearm-roster-player-jersey-number"[^>]*>([\s\S]*?)<\/span>/) || [])[1] || "").replace(/<[^>]+>/g, "").trim(),
    position:  _sidearmField(html, "Position"),
    playerClass: _sidearmField(html, "Class"),
    hometown:  _sidearmField(html, "Hometown"),
    photo:     ""
  };
  // Pick the last background-image URL that isn't the generic placeholder.
  const bgs = [...html.matchAll(/background-image:url\('([^']+)'\)/g)].map((m) => m[1])
    .filter((u) => !/generic_image_missing/i.test(u));
  if (bgs.length) player.photo = absolute(bgs[bgs.length - 1]);

  // Season dropdown: each <li> has data-params with { rp_id, path, year }
  const seasonRe = /sidearm-link-dropdown-link-stats-season[^>]*data-params='([^']+)'/g;
  const seasons = [];
  let sm;
  while ((sm = seasonRe.exec(html))) {
    try {
      const p = JSON.parse(sm[1]);
      if (p && p.rp_id && p.year && p.path) seasons.push({ rpId: p.rp_id, path: p.path, year: p.year });
    } catch (e) { /* skip */ }
  }
  seasons.sort((a, b) => b.year - a.year);   // newest first

  // Fetch each season's stats JSON (parallel)
  const seasonData = await Promise.all(seasons.map(async (s) => {
    const url = `${origin}/services/responsive-roster-bio.ashx?type=stats&rp_id=${s.rpId}&path=${encodeURIComponent(s.path)}&year=${s.year}&player_id=0`;
    try {
      const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15000) });
      if (!r.ok) return { ...s, current_stats: "" };
      const j = await r.json();
      return { ...s, current_stats: j.current_stats || "" };
    } catch (e) { return { ...s, current_stats: "" }; }
  }));

  // Current season = newest with non-empty stats
  const current = seasonData.find((s) => s.current_stats);
  let season = null, lastGame = null;
  if (current) {
    const parsed = _parseSidearmStatsTable(current.current_stats);
    season = { year: current.year, gp: parsed.rowCount, line: parsed.totalsLine, stats: parsed.totals, headers: parsed.headers };
    if (parsed.lastRow) {
      lastGame = { date: parsed.lastRow.date, opponent: parsed.lastRow.opponent, result: parsed.lastRow.result, line: parsed.lastRow.line };
    }
  }

  // Career = sum across seasons with data
  const withStats = seasonData.filter((s) => s.current_stats).map((s) => _parseSidearmStatsTable(s.current_stats));
  let career = null;
  if (withStats.length) {
    const headers = withStats[0].headers;
    const totals = headers.map((h, i) => {
      if (/^(AVG|OBP|SLG|ERA|PCT|FPCT)$/.test(h)) return _ratioStat(h, withStats);
      const sum = withStats.reduce((acc, s) => acc + (Number(s.totals[i]) || 0), 0);
      return String(sum);
    });
    const gp = withStats.reduce((acc, s) => acc + s.rowCount, 0);
    career = { gp, line: totals.join(" · "), stats: totals, headers };
  }

  return { player, season, career, lastGame };
}

function _sidearmField(html, label) {
  const re = new RegExp(`sidearm-roster-player-field-label"[^>]*>${label}<\\/span>\\s*<span[^>]*>([^<]+)`);
  const m = html.match(re);
  return m ? m[1].trim() : "";
}

// Parse one of Sidearm's stats HTML tables; returns headers, tfoot totals, row count, last row.
function _parseSidearmStatsTable(html) {
  const out = { headers: [], totals: [], rowCount: 0, totalsLine: "", lastRow: null };
  const theadM = html.match(/<thead>([\s\S]*?)<\/thead>/);
  if (theadM) {
    out.headers = [...theadM[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)]
      .map((m) => m[1].replace(/<[^>]+>/g, "").trim());
  }
  const tfootM = html.match(/<tfoot>([\s\S]*?)<\/tfoot>/);
  if (tfootM) {
    const cells = [...tfootM[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)]
      .map((m) => m[1].replace(/<[^>]+>/g, "").trim());
    // Sidearm tfoot's "Total" cell has colspan covering a few leading columns (Date/Opponent/W/L).
    // Pad the array so cells[i] lines up with headers[i].
    const diff = out.headers.length - cells.length;
    out.totals = diff > 0 ? [...new Array(diff).fill(""), ...cells] : cells;
    out.totalsLine = cells.join(" · ");
  }
  const tbodyM = html.match(/<tbody>([\s\S]*?)<\/tbody>/);
  if (tbodyM) {
    const rows = [...tbodyM[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
    out.rowCount = rows.length;
    if (rows.length) {
      const cells = [...rows[rows.length - 1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)]
        .map((m) => m[1].replace(/<[^>]+>/g, "").trim());
      out.lastRow = {
        date: cells[0] || "",
        opponent: cells[1] || "",
        result: cells[2] || "",
        line: cells.slice(3).join(" · ")
      };
    }
  }
  return out;
}

// Recompute AVG/OBP/SLG etc. across multiple season tables (we can't just average the per-season values).
function _ratioStat(label, perSeason) {
  const h = perSeason[0].headers;
  const idx = (name) => h.findIndex((x) => x === name);
  const sum = (name) => { const i = idx(name); return perSeason.reduce((a, s) => a + (Number(s.totals[i]) || 0), 0); };
  if (label === "AVG") { const ab = sum("AB"); return ab ? (sum("H") / ab).toFixed(3).replace(/^0/, "") : ".000"; }
  if (label === "OBP") {
    const ab = sum("AB"), bb = sum("BB"), hbp = sum("HBP"), h = sum("H"), sf = sum("SF");
    const denom = ab + bb + hbp + sf;
    return denom ? ((h + bb + hbp) / denom).toFixed(3).replace(/^0/, "") : ".000";
  }
  if (label === "SLG") {
    const ab = sum("AB");
    const tb = sum("H") + sum("2B") + 2 * sum("3B") + 3 * sum("HR");
    return ab ? (tb / ab).toFixed(3).replace(/^0/, "") : ".000";
  }
  return "";   // ERA/PCT/FPCT: fall back to blank when we don't have the raw inputs
}

module.exports = {
  LEAGUES, fmtDetail, parseGame, pickRelevant,
  fetchEspnSchedule, fetchHaSchedule, fetchTeamTrackerSensor, fetchSidearmPlayer,
  parseHaSummary, extractNetwork, parseSidearmLogos, findLogo, getOpponentLogos
};
