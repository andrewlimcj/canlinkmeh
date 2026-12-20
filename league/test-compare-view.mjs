#!/usr/bin/env node
// Compare merge-view rendering: Where you split / Where you met / Full trails.
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, "..", "index.html"), "utf8");
let passed = 0;
function check(name, cond) {
  if (!cond) { console.error("FAIL:", name); process.exit(1); }
  passed++; console.log("ok -", name);
}
check("sections present in code", ["Where you split", "Where you met", "Full trails"].every(s => html.includes(s)));
check("old overview title gone", !html.includes("How your routes split and rejoin"));
check("mockup pill/curve markup", html.includes("wn-rc-pill start") && html.includes("rcCurvesSvg") && html.includes("wn-rc-met-dot"));
check("animations + reduced motion", html.includes("rc-draw") && html.includes("rc-pulse") && html.includes("prefers-reduced-motion: reduce) {\n        .rc-merge"));
check("single back link Today's board", html.includes('leagueShow(html, "Today\'s board"') && !html.includes("Back to Today board"));

// Extract pure helpers + merge renderer and exercise them.
const grab = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const normTitle = s => String(s).trim().toLowerCase();
const rcPathTitles = hops => [hops[0].from].concat(hops.map(h => h.to));
const code = grab("      function rcCurvesSvg(", "      function leagueRenderCompare(");
const rcOverviewHtml = new Function("esc", "normTitle", "rcPathTitles", code + "; return rcOverviewHtml;")(esc, normTitle, rcPathTitles);
const hops = titles => titles.slice(1).map((to, i) => ({ from: titles[i], to }));

// Screenshot case: no shared intermediate.
let out = rcOverviewHtml(
  hops(["National Library Board", "New towns of Singapore", "Singapore", "Outline of Singapore", "Singaporean cuisine", "Satay bee hoon"]),
  hops(["National Library Board", "Libraries in Singapore", "Food courts", "Hawker centre", "Satay bee hoon"]),
  "subzones");
const splitPart = out.slice(0, out.indexOf("Where you met"));
check("no-shared split first hop only", splitPart.includes("New towns of Singapore") && splitPart.includes("Libraries in Singapore") && !splitPart.includes("Outline of Singapore") && !splitPart.includes("Hawker centre") && !out.includes("Outline of Singapore"));
check("no-shared met honest", out.includes("Where you met") && out.includes("only meet at the start and finish") && out.includes("Satay bee hoon"));

// Shared intermediate.
out = rcOverviewHtml(
  hops(["PayNow", "Monetary Authority of Singapore", "Singapore", "Expressways of Singapore", "Pan Island Expressway"]),
  hops(["PayNow", "Singapore dollar", "Singapore", "Expressways of Singapore", "Pan Island Expressway"]),
  "mate");
check("shared split lanes", out.includes("Monetary Authority of Singapore") && out.includes("Singapore dollar"));
check("shared met node", out.includes("wn-rc-met") && out.includes(">Singapore</span>"));

// Identical routes.
const same = hops(["A", "B", "C"]);
out = rcOverviewHtml(same, same, "mate");
check("identical split/met pills", out.includes("Where you split") && out.includes("Where you met"));

console.log(`compare-view ${passed}/${passed} pass`);
