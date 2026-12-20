#!/usr/bin/env node
// What's New popup tests: route compare (21 Dec only) then
// Flip bonus (20 Dec, extended to 21 Dec), then join league
// for non-members or play-for-points for unfinished members.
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
check("flip copy started yesterday", html.includes("<b>Started yesterday</b>") && !html.includes("<b>Starting today</b>"));
check("mini board badge +1 Flip bonus", html.includes("league-flip-badge wn-fb-badge\">+1 Flip bonus"));
check("no route compare in popup illustration", !html.includes("wn-fb-compare"));
check("steps Normal/Flip/badge", html.includes("Play the Normal daily") && html.includes("Finish Flip to earn the badge"));
check("hints allowed, practice excluded", html.includes("Hints are allowed. Practice and past-puzzle Flip runs"));
check("route compare popup title", html.includes("Compare routes with your league"));
check("merge illustration sections", html.includes("Where you split") && html.includes("Where you met") && html.includes("Full trails"));
check("real PayNow examples", html.includes("Monetary Authority of Singapore") && html.includes("Singapore dollar") && html.includes("Pan Island Expressway"));
check("trail markers", html.includes("Only you") && html.includes("Only mate") && html.includes(">Same<"));
check("sharing copy no opt-out", html.includes("shared with your leagues, from today only") && !html.includes("Don't share my routes") && !html.includes("Don&rsquo;t share my routes"));
check("no opt-out settings copy", !html.includes("Share my route and link snippets with my leagues"));
check("no Flip bonus card on experimental page", !html.includes('id="fbExpCard"') && !html.includes('id="fbExpToggle"'));
check("one Got it CTA per popup", (html.match(/id="rcWhatsNewBtn"/g) || []).length === 1 && (html.match(/id="rcCompareWhatsNewBtn"/g) || []).length === 1);
check("reduced motion disables badge/modal animation", html.includes("@media (prefers-reduced-motion: reduce) { .wn-fb-modal, .wn-fb-badge { animation: none; } }"));
check("mobile board CSS", html.includes("@media (max-width: 480px) { .wn-fb-row"));
check("preview buttons in settings", html.includes('id="fbWhatsNewPreview"') && html.includes('id="rcWhatsNewPreview"'));
check("route popup date gate 2026-12-21", html.includes('var RC_WN_DATE = "2026-12-21"'));
check("flip popup dates 20+21 Dec", html.includes('var FB_WN_DATES = ["2026-12-20", "2026-12-21"]'));
check("flip seen key unchanged (no repeat)", html.includes('var FB_WN_KEY = "canlinkmeh:route-compare-wn:v1"'));
check("join+points popup priority guard incl async recheck", html.includes("never stack join/points on it"));
check("league popup priority guard", html.includes("rcWhatsNewDue() ||") && html.includes("wnLaunchDay"));
check("sequential WN then join/points, points not suppressed all day", html.includes("then Flip bonus") && html.includes("maybeShowHomeLeaguePopup(true)") && html.includes("(!wnLaunchDay || wnAllSeen()) && activeLeagues.length") && !html.includes("!wnLaunchDay && activeLeagues.length"));
check("join/points gated on wnAllSeen incl async recheck", (html.match(/!wnAllSeen\(\)/g) || []).length >= 2);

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
function makeEnv({ date, seenRc = false, seenFb = false, history = [{ outcome: "finished" }], shownDay = null }) {
  const store = {};
  if (seenRc) store["canlinkmeh:route-compare-wn-2026-12-21:v1"] = "1";
  if (seenFb) store["canlinkmeh:route-compare-wn:v1"] = "1";
  if (shownDay) store["canlinkmeh:whats-new-2026-12-21-shown-day:v1"] = shownDay;
  const ctx = {
    sgTodayKey: () => date,
    RC_WN_DATE: "2026-12-21",
    RC_WN_KEY: "canlinkmeh:route-compare-wn-2026-12-21:v1",
    FB_WN_KEY: "canlinkmeh:route-compare-wn:v1",
    FB_WN_DATES: ["2026-12-20", "2026-12-21"],
    RC_WN_SHOWN_DAY_KEY: "canlinkmeh:whats-new-2026-12-21-shown-day:v1",
    ROUTE_COMPARE_DISABLED: false,
    FLIP_BONUS_DISABLED: false,
    localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    loadHistory: () => history,
  };
  vm.createContext(ctx);
  vm.runInContext(extract("wnHasFinished") + "\n" + extract("rcWhatsNewDue") + "\n" + extract("fbWhatsNewDue") + "\n" + extract("rcWhatsNewShownToday") + "\n" + extract("rcWhatsNewDay") + "\n" + extract("wnAllSeen"), ctx);
  return ctx;
}
// Route compare popup: 21 Dec only, once, finished players.
check("route due 21 Dec for finisher", makeEnv({ date: "2026-12-21" }).rcWhatsNewDue() === true);
check("route not due 20 Dec", makeEnv({ date: "2026-12-20" }).rcWhatsNewDue() === false);
check("route not due 22 Dec if missed", makeEnv({ date: "2026-12-22" }).rcWhatsNewDue() === false);
check("route once-only: seen suppresses", makeEnv({ date: "2026-12-21", seenRc: true }).rcWhatsNewDue() === false);
check("route brand-new not due before first finish", makeEnv({ date: "2026-12-21", history: [] }).rcWhatsNewDue() === false);
check("route brand-new due after first finish today", makeEnv({ date: "2026-12-21", history: [{ date: "2026-12-21", outcome: "finished" }] }).rcWhatsNewDue() === true);
check("route gave-up only not due", makeEnv({ date: "2026-12-21", history: [{ outcome: "gaveup" }] }).rcWhatsNewDue() === false);
// Flip bonus popup: 20 Dec + extended 21 Dec, once-only.
check("flip due 20 Dec for everyone incl brand-new", makeEnv({ date: "2026-12-20", history: [] }).fbWhatsNewDue() === true);
check("flip due 21 Dec if missed yesterday", makeEnv({ date: "2026-12-21" }).fbWhatsNewDue() === true);
check("flip not repeated if seen 20 Dec", makeEnv({ date: "2026-12-21", seenFb: true }).fbWhatsNewDue() === false);
check("flip not due 22 Dec", makeEnv({ date: "2026-12-22" }).fbWhatsNewDue() === false);
check("flip brand-new waits for first finish on 21 Dec", makeEnv({ date: "2026-12-21", history: [] }).fbWhatsNewDue() === false);
// Sequence on 21 Dec: route first, then flip, then join.
check("sequence: both due -> route first", (() => { const e = makeEnv({ date: "2026-12-21" }); return e.rcWhatsNewDue() && e.fbWhatsNewDue() && e.rcWhatsNewDay(); })());
check("sequence: route seen -> flip next", (() => { const e = makeEnv({ date: "2026-12-21", seenRc: true }); return !e.rcWhatsNewDue() && e.fbWhatsNewDue(); })());
check("sequence: both seen -> join may follow", (() => { const e = makeEnv({ date: "2026-12-21", seenRc: true, seenFb: true }); return !e.rcWhatsNewDue() && !e.fbWhatsNewDue(); })());
check("launch day false 22 Dec (league popups resume)", makeEnv({ date: "2026-12-22" }).rcWhatsNewDay() === false);
// Play-for-points / join gate: only after both What's New seen.
check("points gate: neither seen -> wait", makeEnv({ date: "2026-12-21" }).wnAllSeen() === false);
check("points gate: route seen, flip unseen -> wait", makeEnv({ date: "2026-12-21", seenRc: true }).wnAllSeen() === false);
check("points gate: flip seen yesterday, route unseen -> wait", makeEnv({ date: "2026-12-21", seenFb: true }).wnAllSeen() === false);
check("points gate: both seen -> member points / non-member join may show", makeEnv({ date: "2026-12-21", seenRc: true, seenFb: true }).wnAllSeen() === true);
check("points gate: brand-new unseen waits (WN after first finish first)", makeEnv({ date: "2026-12-21", history: [] }).wnAllSeen() === false);
check("points gate: 22 Dec normal behaviour", makeEnv({ date: "2026-12-22" }).wnAllSeen() === true);
check("shown-today flag", makeEnv({ date: "2026-12-21", shownDay: "2026-12-21" }).rcWhatsNewShownToday() === true);
console.log(`\n${passed} passed`);
