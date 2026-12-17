/* MMM-OpenSky-SportsPage node helper
 *   SPORTSPAGE_FETCH { key, card }  → SPORTSPAGE_RESULT { key, next | null, upcoming: [], error? }
 *
 * Same data path as MMM-OpenSky-Sports, but returns more schedule context (next game + upcoming games)
 * so the full page can render both a hero card and a "Coming Up" rail.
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
      if (c.source === "haCalendar" && c.entity) {
        const card = { team: c.team, name: c.name, logo: c.logo, opponentAbbr: c.opponentAbbr, opponentLogoFeed: c.opponentLogoFeed, opponentLogos: c.opponentLogos };
        const res = await sports.fetchHaSchedule(c.entity, card, daysAhead, upcomingCount, { secret });
        next = res.next; upcoming = res.upcoming;
      } else if (c.league && c.team) {
        const leaguePath = sports.LEAGUES[c.league];
        if (!leaguePath) throw new Error(`unknown league "${c.league}"`);
        const res = await sports.fetchEspnSchedule(leaguePath, String(c.team).toUpperCase(), daysAhead, upcomingCount);
        next = res.next; upcoming = res.upcoming;
      } else {
        throw new Error("card needs {league, team} or {source:'haCalendar', entity}");
      }
      this.sendSocketNotification("SPORTSPAGE_RESULT", { key: p.key, next, upcoming });
    } catch (e) {
      this.sendSocketNotification("SPORTSPAGE_RESULT", { key: p.key, next: null, upcoming: [], error: e.message });
    }
  }
});
