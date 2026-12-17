/* MMM-OpenSky-Sports node helper
 *   SPORTS_FETCH { key, ... } → SPORTS_RESULT { key, game | null, error? }
 *
 * Dispatches to one of three data paths in lib/sports.js:
 *   - entity "sensor.*"  → Team Tracker (HACS) sensor
 *   - source "haCalendar"→ Home Assistant calendar entity (Fredonia, iCal custom)
 *   - league + team      → ESPN scoreboard directly
 */
const path = require("path");
const NodeHelper = require("node_helper");
const { secret } = require(path.join(global.root_path, "modules", "opensky-lib", "secrets.js"));
const sports = require(path.join(global.root_path, "modules", "opensky-lib", "sports.js"));

module.exports = NodeHelper.create({
  async socketNotificationReceived(n, p) {
    if (n !== "SPORTS_FETCH" || !p || !p.key) return;
    try {
      const daysAhead = Math.max(1, Math.min(400, Number(p.daysAhead) || 30));
      let next = null;
      if (p.entity && String(p.entity).startsWith("sensor.")) {
        const res = await sports.fetchTeamTrackerSensor(p.entity, { secret });
        next = res.next;
      } else if (p.source === "haCalendar") {
        if (!p.entity) throw new Error("haCalendar card has no entity");
        const card = { team: p.team, name: p.name, logo: p.logo, opponentAbbr: p.opponentAbbr, opponentLogoFeed: p.opponentLogoFeed, opponentLogoSchedule: p.opponentLogoSchedule, opponentLogos: p.opponentLogos };
        const res = await sports.fetchHaSchedule(p.entity, card, daysAhead, 0, { secret });
        next = res.next;
      } else {
        const leaguePath = sports.LEAGUES[p.league];
        if (!leaguePath) throw new Error(`unknown league "${p.league}"`);
        const res = await sports.fetchEspnSchedule(leaguePath, p.team, daysAhead, 0);
        next = res.next;
      }
      this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: next });
    } catch (e) {
      this.sendSocketNotification("SPORTS_RESULT", { key: p.key, game: null, error: e.message });
    }
  }
});
