/* MMM-OpenSky-SportsPage node helper
 *   SPORTSPAGE_FETCH { key, card, daysAhead, upcomingCount } → SPORTSPAGE_RESULT { key, next, upcoming, error? }
 *
 * Dispatches by card shape:
 *   - card.entity "sensor.*"  → Team Tracker sensor (rich next-game data). If card.calendar is also set,
 *                               the paired calendar.* entity fills the Coming Up rail with future games.
 *   - card.source "haCalendar"→ HA calendar entity (Fredonia / iCal)
 *   - card.league + .team     → ESPN scoreboard
 */
const path = require("path");
const NodeHelper = require("node_helper");
const { secret } = require(path.join(global.root_path, "modules", "opensky-lib", "secrets.js"));
const sports = require(path.join(global.root_path, "modules", "opensky-lib", "sports.js"));

module.exports = NodeHelper.create({
  async socketNotificationReceived(n, p) {
    if (n !== "SPORTSPAGE_FETCH" || !p || !p.key || !p.card) return;
    try {
      const daysAhead = Math.max(1, Math.min(400, Number(p.daysAhead) || 30));
      const upcomingCount = Math.max(0, Math.min(20, Number(p.upcomingCount) || 6));
      const c = p.card;
      let next = null, upcoming = [];
      // Sidearm player profile (Gio's card): scrape bio + stats from a roster page.
      if (c.source === "sidearmPlayer" && c.url) {
        const profile = await sports.fetchSidearmPlayer(c.url);
        this.sendSocketNotification("SPORTSPAGE_RESULT", { key: p.key, player: profile, next: null, upcoming: [] });
        return;
      }
      if (c.entity && String(c.entity).startsWith("sensor.")) {
        const sensor = await sports.fetchTeamTrackerSensor(c.entity, { secret });
        next = sensor.next;
        const meta = sensor.meta || {};
        // Upcoming schedule: prefer ESPN (comes with opponent logos). Fall back to the paired HA calendar
        // for leagues ESPN doesn't cover (or when ESPN fails). This fixes the "Coming Up" rail showing
        // bare "MTL" abbreviations instead of team crests.
        const leaguePath = sports.LEAGUES[String(meta.league_path || "").toLowerCase()];
        if (leaguePath && /^[A-Z0-9]{2,5}$/.test(String(meta.team_abbr || ""))) {
          try {
            const espn = await sports.fetchEspnSchedule(leaguePath, meta.team_abbr, daysAhead, upcomingCount + 2);
            upcoming = espn.upcoming
              .filter((g) => !next || Math.abs(g.start - next.start) > 60000)
              .slice(0, upcomingCount);
          } catch (e) { /* fall through to calendar */ }
        }
        if (!upcoming.length && c.calendar) {
          const calCard = {
            team: meta.team_abbr || c.team || "",
            name: meta.team_long_name || meta.team_name || c.name || ""
          };
          try {
            const cal = await sports.fetchHaSchedule(c.calendar, calCard, daysAhead, upcomingCount + 2, { secret });
            upcoming = cal.upcoming
              .filter((g) => !next || Math.abs(g.start - next.start) > 60000)
              .slice(0, upcomingCount);
          } catch (e) { /* non-fatal */ }
        }
      } else if (c.source === "haCalendar" && c.entity) {
        const card = { team: c.team, name: c.name, logo: c.logo, opponentAbbr: c.opponentAbbr, opponentLogoFeed: c.opponentLogoFeed, opponentLogoSchedule: c.opponentLogoSchedule, opponentLogos: c.opponentLogos };
        const res = await sports.fetchHaSchedule(c.entity, card, daysAhead, upcomingCount, { secret });
        next = res.next; upcoming = res.upcoming;
      } else if (c.league && c.team) {
        const leaguePath = sports.LEAGUES[c.league];
        if (!leaguePath) throw new Error(`unknown league "${c.league}"`);
        const res = await sports.fetchEspnSchedule(leaguePath, String(c.team).toUpperCase(), daysAhead, upcomingCount);
        next = res.next; upcoming = res.upcoming;
      } else {
        throw new Error("card needs {entity:'sensor.*'}, {source:'haCalendar',entity:'calendar.*'}, or {league, team}");
      }
      this.sendSocketNotification("SPORTSPAGE_RESULT", { key: p.key, next, upcoming });
    } catch (e) {
      this.sendSocketNotification("SPORTSPAGE_RESULT", { key: p.key, next: null, upcoming: [], error: e.message });
    }
  }
});
