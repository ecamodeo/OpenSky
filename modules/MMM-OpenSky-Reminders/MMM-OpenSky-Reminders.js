/* MMM-OpenSky-Reminders — fixed-top banner for recurring reminders (trash night, move cars, …).
 *
 * Config (opensky.json → reminders.items):
 *   { "id": "trash", "days": ["thu"], "fromHour": 17, "untilHour": 24,
 *     "title": "Take out trash and recycling tonight",
 *     "subtitle": "Pickup is tomorrow morning",
 *     "icon": "trash" }
 *
 * - days: ["mon","tue","wed","thu","fri","sat","sun"] (case-insensitive)
 * - fromHour/untilHour: integers 0-24. Banner shows while now is in [fromHour, untilHour) on a matching day.
 * - icon: "trash" | "car" | "bell" (default).
 * - Tap "Done" or the × to dismiss for the day; localStorage remembers it until the window closes.
 *
 * No node helper — this is a client-only module that injects a fixed element into <body>.
 */
Module.register("MMM-OpenSky-Reminders", {
  defaults: { items: [] },

  getStyles() { return ["MMM-OpenSky-Reminders.css"]; },

  start() {
    this.banner = null;
    // Tick every 30 s — plenty to catch the hour boundary without being noisy
    setInterval(() => this.tick(), 30 * 1000);
    // First tick on next frame so DOM is ready
    setTimeout(() => this.tick(), 100);
  },

  // MM wants a DOM node even though we render into body
  getDom() { const d = document.createElement("div"); d.style.display = "none"; return d; },

  tick() {
    const active = (this.config.items || []).find((r) => this.isActiveNow(r) && !this.isDismissedToday(r));
    if (active) this.showBanner(active); else this.hideBanner();
  },

  isActiveNow(r) {
    const now = new Date();
    const dayShort = ["sun","mon","tue","wed","thu","fri","sat"][now.getDay()];
    const days = (r.days || []).map((d) => String(d).toLowerCase().slice(0, 3));
    if (!days.includes(dayShort)) return false;
    const hour = now.getHours() + now.getMinutes() / 60;
    const from = Number(r.fromHour);
    const until = Number(r.untilHour);
    if (!Number.isFinite(from) || !Number.isFinite(until)) return false;
    return hour >= from && hour < until;
  },

  dismissKey(r) {
    const d = new Date();
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
    return `osreminder.${r.id || "x"}.${key}`;
  },

  isDismissedToday(r) {
    try { return localStorage.getItem(this.dismissKey(r)) === "1"; } catch (e) { return false; }
  },

  dismissToday(r) {
    try { localStorage.setItem(this.dismissKey(r), "1"); } catch (e) { /* storage disabled */ }
    this.hideBanner();
  },

  showBanner(r) {
    if (this.banner && this.banner.dataset.rid === String(r.id || "")) return;   // already showing this one
    this.hideBanner();
    const el = document.createElement("div");
    el.className = "osr-banner";
    el.dataset.rid = String(r.id || "");
    el.innerHTML = `
      <span class="osr-ic"></span>
      <div class="osr-msg">
        <div class="osr-title"></div>
        <div class="osr-sub"></div>
      </div>
      <button class="osr-done" type="button">Done</button>
      <button class="osr-close" type="button" aria-label="Dismiss">&times;</button>
    `;
    el.querySelector(".osr-ic").appendChild(this.iconFor(r.icon));
    el.querySelector(".osr-title").textContent = r.title || "";
    el.querySelector(".osr-sub").textContent = r.subtitle || "";
    el.querySelector(".osr-done").onclick = () => this.dismissToday(r);
    el.querySelector(".osr-close").onclick = () => this.dismissToday(r);
    document.body.appendChild(el);
    this.banner = el;
  },

  hideBanner() {
    if (!this.banner) return;
    this.banner.remove();
    this.banner = null;
  },

  iconFor(name) {
    const svg = (paths) => {
      const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("fill", "none");
      s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "2.2");
      s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round");
      s.innerHTML = paths; return s;
    };
    if (name === "trash") return svg('<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M5 6l1 14h12l1-14"/><path d="M10 10v6M14 10v6"/>');
    if (name === "car") return svg('<path d="M4 15l2-6a3 3 0 0 1 3-2h6a3 3 0 0 1 3 2l2 6"/><path d="M4 15h16v4H4z"/><circle cx="7.5" cy="19" r="1.5"/><circle cx="16.5" cy="19" r="1.5"/>');
    return svg('<path d="M18 16v-5a6 6 0 1 0-12 0v5l-2 2h16l-2-2z"/><path d="M10 20a2 2 0 0 0 4 0"/>');
  }
});
