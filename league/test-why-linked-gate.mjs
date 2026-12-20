#!/usr/bin/env node
// Finish-screen "Why are these linked?" gate tests.
// Connectors release together with route compare: hidden before
// promotion 21 Dec 2026 (experimental toggle removed at launch),
// everyone from promotion. Run: node league/test-why-linked-gate.mjs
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
for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
check("inline scripts parse", true);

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

function makeEnv({ date, whitelisted = false, expOn = false, shareOn = true, path, hops }) {
  const store = {};
  if (expOn) store["canlinkmeh:route-compare-exp:v1"] = "1";
  store["canlinkmeh:route-share:v1"] = shareOn ? "1" : "0";
  const els = {
    finishSteps: { hidden: true },
    finishStepsList: { innerHTML: "" },
    finishRouteTitle: { hidden: true, textContent: "" },
    finishRouteTotal: { hidden: true, textContent: "" },
  };
  const ctx = {
    sgTodayKey: () => date,
    ROUTE_COMPARE_PROMOTE_DATE: "2026-12-21",
    ROUTE_COMPARE_DISABLED: false,
    RC_SHARE_KEY: "canlinkmeh:route-share:v1",
    expWhitelisted: whitelisted,
    localStorage: { getItem: (k) => (k in store ? store[k] : null) },
    $: (id) => els[id],
    state: { path, routeHops: hops, clicks: path.length - 1, race: { id: "daily" } },
    lastFinishKind: "finished",
    clickDotIndices: (p) => p.slice(1).map(() => 3),
    loadOfficial: () => null,
    leagueBoardData: null,
    normTitle: (t) => String(t || "").trim().toLowerCase(),
    esc: (t) => String(t),
    rcWhyHtml: (h) => '<details class="rc-why"><summary>Why are these linked?</summary>' + h.snippet + "</details>",
    ROUTE_DOT_HEX: ["#d92b2b", "#e8710a", "#f0b90b", "#1a9e4b"],
  };
  vm.createContext(ctx);
  vm.runInContext(
    extract("rcPromoted") + "\n" +
    extract("rcShareOn") + "\n" + extract("rcWhyVisible") + "\n" +
    extract("renderFinishSteps"), ctx);
  ctx.renderFinishSteps();
  return { ctx, html: els.finishStepsList.innerHTML };
}

const normalPath = ["PayNow", "Singapore", "Pan Island Expressway"];
const normalHops = [
  { from: "PayNow", to: "Singapore", snippet: "snippet-one" },
  { from: "Singapore", to: "Pan Island Expressway", snippet: "snippet-two" },
];
const flipPath = ["Pan Island Expressway", "Changi Airport", "Singapore", "PayNow"];
const flipHops = [
  { from: "Pan Island Expressway", to: "Changi Airport", snippet: "flip-one" },
  { from: "Changi Airport", to: "Singapore", snippet: "flip-two" },
  { from: "Singapore", to: "PayNow", snippet: "flip-three" },
];

// Today 20 Dec: public players see titles/dots only.
let r = makeEnv({ date: "2026-12-20", path: normalPath, hops: normalHops });
check("20 Dec public Normal: no connectors", !r.html.includes("Why are these linked?") && !r.html.includes("snippet-one"));
check("20 Dec public Normal: titles still shown", r.html.includes("PayNow") && r.html.includes("Pan Island Expressway"));
r = makeEnv({ date: "2026-12-20", path: flipPath, hops: flipHops });
check("20 Dec public Flip: no connectors", !r.html.includes("Why are these linked?") && !r.html.includes("flip-one"));

// Toggle on but not whitelisted: still hidden.
r = makeEnv({ date: "2026-12-20", expOn: true, whitelisted: false, path: normalPath, hops: normalHops });
check("20 Dec toggle-on non-whitelisted: no connectors", !r.html.includes("Why are these linked?"));

// Whitelisted but toggle off: hidden.
r = makeEnv({ date: "2026-12-20", expOn: false, whitelisted: true, path: flipPath, hops: flipHops });
check("20 Dec whitelisted toggle-off Flip: no connectors", !r.html.includes("Why are these linked?"));

// No experimental preview any more: whitelisted + old toggle key still hidden pre-promotion.
r = makeEnv({ date: "2026-12-20", expOn: true, whitelisted: true, path: normalPath, hops: normalHops });
check("20 Dec whitelisted old-toggle Normal: no connectors", !r.html.includes("Why are these linked?"));
r = makeEnv({ date: "2026-12-20", expOn: true, whitelisted: true, path: flipPath, hops: flipHops });
check("20 Dec whitelisted old-toggle Flip: no connectors", !r.html.includes("Why are these linked?"));

// Promotion 21 Dec: everyone, no toggle/whitelist needed.
r = makeEnv({ date: "2026-12-21", path: normalPath, hops: normalHops });
check("21 Dec promoted Normal: connectors for everyone", (r.html.match(/Why are these linked\?/g) || []).length === 2);
r = makeEnv({ date: "2026-12-21", path: flipPath, hops: flipHops });
check("21 Dec promoted Flip: connectors for everyone", (r.html.match(/Why are these linked\?/g) || []).length === 3);

// Share opt-out after promotion: own-route connectors remain.
r = makeEnv({ date: "2026-12-21", shareOn: false, path: normalPath, hops: normalHops });
check("21 Dec share opt-out: own connectors remain", r.html.includes("Why are these linked?"));

// Settings page: experimental toggle gone, share opt-out remains.
check("no experimental route compare toggle", !html.includes("Route compare (experimental)") && !html.includes('id="rcExpToggle"'));
check("settings share opt-out present", html.includes('id="rcShareToggle"') && html.includes("Share my route and link snippets with my leagues"));
check("settings title", html.includes('<h2 class="exp-title">Settings</h2>'));
check("whitelist preview button remains", html.includes('id="fbWhatsNewPreview"'));

console.log(`\n${passed} passed`);
