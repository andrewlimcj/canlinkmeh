#!/usr/bin/env node
// What's New Flip bonus popup tests (20 Dec 2026, today only).
// Run: node league/test-whats-new.mjs
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "index.html"), "utf8");
let passed = 0;
function check(name, cond, extra) {
  if (!cond) { console.error("FAIL:", name, extra ?? ""); process.exit(1); }
  passed++; console.log("ok -", name);
}
// Syntax: compile every inline script block.
for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
  new vm.Script(m[1]);
}
check("inline scripts parse", true);

// Copy / illustration
check("eyebrow What's new", html.includes("What&rsquo;s new"));
check("title Flip now earns a bonus point", html.includes("Flip now earns a"));
check("starts today", html.includes("<b>Starting today</b>"));
check("mini board badge +1 Flip bonus", html.includes("league-flip-badge wn-fb-badge\">+1 Flip bonus"));
check("no route compare in popup illustration", !html.includes("wn-fb-compare"));
check("steps Normal/Flip/badge", html.includes("Play the Normal daily") && html.includes("Finish Flip to earn the badge"));
check("hints allowed, practice excluded", html.includes("Hints are allowed. Practice and past-puzzle Flip runs"));
check("no route compare section in popup", !html.includes("wn-rc-section") && !html.includes("Also new: route compare"));
check("route sharing opt-out remains in settings copy", html.includes("Share my route and link snippets with my leagues"));
check("no Flip bonus card on experimental page", !html.includes('id="fbExpCard"') && !html.includes('id="fbExpToggle"'));
check("one Got it CTA", (html.match(/id="rcWhatsNewBtn"/g) || []).length === 1);
check("reduced motion disables badge/modal animation", html.includes("@media (prefers-reduced-motion: reduce) { .wn-fb-modal, .wn-fb-badge { animation: none; } }"));
check("mobile board CSS", html.includes("@media (max-width: 480px) { .wn-fb-row"));
check("preview button in settings", html.includes('id="fbWhatsNewPreview"'));
check("date gate today only 2026-12-20", html.includes('var RC_WN_DATE = "2026-12-20"'));
check("join+points popup priority guard incl async recheck", html.includes("never stack join/points on it"));
check("league popup priority guard", html.includes("rcWhatsNewDue()) {") && html.includes("wnLaunchDay"));
check("sequential WN then join, no points today", html.includes("then join popup") && html.includes("maybeShowHomeLeaguePopup(true)") && html.includes("!wnLaunchDay && activeLeagues.length"));

// Behaviour: extract and eval the due/shown functions with stubs.
function extract(name) {
  const start = html.indexOf("function " + name + "(");
  if (start < 0) throw new Error("missing " + name);
  let depth = 0;
  for (let i = html.indexOf("{", start); i < html.length; i++) {
    if (html[i] === "{") depth++;
    if (html[i] === "}" && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error("unbalanced " + name);
}
function makeEnv({ date, seen = false, history = [{ outcome: "finished" }], shownDay = null }) {
  const store = {};
  if (seen) store["canlinkmeh:route-compare-wn:v1"] = "1";
  if (shownDay) store["canlinkmeh:whats-new-2026-12-20-shown-day:v1"] = shownDay;
  const ctx = {
    sgTodayKey: () => date,
    RC_WN_DATE: "2026-12-20",
    RC_WN_KEY: "canlinkmeh:route-compare-wn:v1",
    RC_WN_SHOWN_DAY_KEY: "canlinkmeh:whats-new-2026-12-20-shown-day:v1",
    ROUTE_COMPARE_DISABLED: false,
    FLIP_BONUS_DISABLED: false,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    loadHistory: () => history,
  };
  vm.createContext(ctx);
  vm.runInContext(extract("rcWhatsNewDue") + "\n" + extract("rcWhatsNewShownToday") + "\n" + extract("rcWhatsNewDay"), ctx);
  return ctx;
}
check("due today 20 Dec for existing finisher", makeEnv({ date: "2026-12-20" }).rcWhatsNewDue() === true);
check("not due tomorrow 21 Dec if missed", makeEnv({ date: "2026-12-21" }).rcWhatsNewDue() === false);
check("not due before 20 Dec", makeEnv({ date: "2026-12-19" }).rcWhatsNewDue() === false);
check("once-only: seen suppresses", makeEnv({ date: "2026-12-20", seen: true }).rcWhatsNewDue() === false);
check("brand-new sees WN first today", makeEnv({ date: "2026-12-20", history: [] }).rcWhatsNewDue() === true);
check("gave-up only sees WN today", makeEnv({ date: "2026-12-20", history: [{ outcome: "gaveup" }] }).rcWhatsNewDue() === true);
check("shown-today flag true today (join may follow, points suppressed)", makeEnv({ date: "2026-12-20", shownDay: "2026-12-20" }).rcWhatsNewShownToday() === true);
check("shown flag does not suppress tomorrow league popup", makeEnv({ date: "2026-12-21", shownDay: "2026-12-20" }).rcWhatsNewShownToday() === false);

check("launch day true for brand-new (WN first, join after)", (() => { const e = makeEnv({ date: "2026-12-20", history: [] }); return e.rcWhatsNewDue() === true && e.rcWhatsNewDay() === true; })());
check("launch day false tomorrow (league popups resume)", makeEnv({ date: "2026-12-21", history: [] }).rcWhatsNewDay() === false);
console.log(`\n${passed} passed`);
