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

// Extract pure helpers + merge renderer and exercise them.
const grab = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const normTitle = s => String(s).trim().toLowerCase();
const rcPathTitles = hops => [hops[0].from].concat(hops.map(h => h.to));
const code = grab("      function rcAnchors(", "      function leagueRenderCompare(");
const rcOverviewHtml = new Function("esc", "normTitle", "rcPathTitles", code + "; return rcOverviewHtml;")(esc, normTitle, rcPathTitles);
const hops = titles => titles.slice(1).map((to, i) => ({ from: titles[i], to }));

// Screenshot case: no shared intermediate.
let out = rcOverviewHtml(
  hops(["National Library Board", "New towns of Singapore", "Singapore", "Outline of Singapore", "Singaporean cuisine", "Satay bee hoon"]),
  hops(["National Library Board", "Libraries in Singapore", "Food courts", "Hawker centre", "Satay bee hoon"]),
  "subzones");
check("no-shared split section", out.includes("Where you split") && out.includes("New towns of Singapore") && out.includes("Libraries in Singapore"));
check("no-shared met honest", out.includes("Where you met") && out.includes("only meet at the start and finish") && out.includes("Satay bee hoon"));

// Shared intermediate.
out = rcOverviewHtml(
  hops(["PayNow", "Monetary Authority of Singapore", "Singapore", "Expressways of Singapore", "Pan Island Expressway"]),
  hops(["PayNow", "Singapore dollar", "Singapore", "Expressways of Singapore", "Pan Island Expressway"]),
  "mate");
check("shared split lanes", out.includes("Monetary Authority of Singapore") && out.includes("Singapore dollar"));
check("shared met node", out.includes("Shared hop") && out.includes("pass through Singapore"));

// Identical routes.
const same = hops(["A", "B", "C"]);
out = rcOverviewHtml(same, same, "mate");
check("identical never split", out.includes("You never split") && out.includes("together the whole way"));

console.log(`compare-view ${passed}/${passed} pass`);
