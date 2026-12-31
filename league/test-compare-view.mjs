#!/usr/bin/env node
// Compare view exactly as Andrew's mockup screenshots 21 Dec 2026:
// WHERE YOU SPLIT, WHERE YOU MET overview panel + FULL TRAILS cards.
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
check("mockup headings", html.includes("Where you split, where you met") &&
  html.includes("<span>Overview</span>") && html.includes("<h3>Full trails</h3>") &&
  html.includes("Tap a connection to see why"));
check("mockup labels", html.includes("Split after ") && html.includes("Met again at "));
check("single back link Today's board", html.includes('leagueShow(html, "Today\'s board"') &&
  !html.includes("Back to Today board"));
check("animations + reduced motion", html.includes("rc2-grow") &&
  html.includes(".rc2-pill, .rc2-conn"));

const grab = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const normTitle = s => String(s).trim().toLowerCase();
const rcPathTitles = hops => [hops[0].from].concat(hops.map(h => h.to));
const rcHighlightSnippet = (snip, hop) => esc(snip).replace(hop.to, "<mark>" + hop.to + "</mark>");
const leagueEmojiHtml = () => "";
const code = grab("      function rcDotColor(", "      function leagueRenderCompare(");
const fns = new Function("esc", "normTitle", "rcPathTitles", "rcHighlightSnippet", "leagueEmojiHtml",
  code + "; return { rcOverviewHtml, rcTrailCardHtml, rc2WhyHtml, rcDotColor };")(
  esc, normTitle, rcPathTitles, rcHighlightSnippet, leagueEmojiHtml);
const hops = titles => titles.slice(1).map((to, i) => ({ from: titles[i], to, type: "body", snippet: "Link to " + to }));

let out = fns.rcOverviewHtml(
  hops(["Chingay parade", "Penang", "Crazy Rich Asians", "Fiona Xie", "Gong Cha"]),
  hops(["Chingay parade", "Penang", "Michelle Yeoh", "Fiona Xie", "Gong Cha"]), "Matty");
check("mockup shared prefix pills", out.includes("Chingay parade") && out.includes("Penang"));
check("mockup split after Penang", out.includes("Split after Penang"));
check("mockup tinted boxes", out.includes('rc2-box you') && out.includes('rc2-box mate') &&
  out.includes("Crazy Rich Asians") && out.includes("Michelle Yeoh") && out.includes(">Matty<"));
check("mockup met again at Fiona Xie", out.includes("Met again at Fiona Xie") && out.includes("Gong Cha"));
check("dot colours mockup", fns.rcDotColor(0, 5) === "#1c2430" && fns.rcDotColor(1, 5) === "#e03131" &&
  fns.rcDotColor(2, 5) === "#e8710a" && fns.rcDotColor(3, 5) === "#f2c94c" && fns.rcDotColor(4, 5) === "#1a9e4b");

out = fns.rcOverviewHtml(
  hops(["National Library Board", "New towns of Singapore", "Singapore", "Satay bee hoon"]),
  hops(["National Library Board", "Malay language", "Indonesia", "Satay bee hoon"]), "subzones");
check("no-shared split after start", out.includes("Split after National Library Board"));
check("no-shared met at finish, no verdict text", out.includes("Met again at Satay bee hoon") &&
  !out.includes("only meet at the start and finish") && !html.includes("rc-verdict") &&
  !html.includes("did it in fewer clicks"));
check("smaller compare fonts", html.includes(".rc2-title { font-size: 20.5px; }") &&
  html.includes(".rc2-node-name { font-size: 13.5px;") &&
  html.includes("min-height: 44px; color: var(--accent); font-size: 12.5px;") &&
  html.includes(".rc2-dot { flex: none; width: 12px; height: 12px;") &&
  html.includes("width: 14px; height: 14px; z-index: 1;"));

const same = hops(["A", "B", "C"]);
out = fns.rcOverviewHtml(same, same, "mate");
check("identical honest, no boxes", out.includes("exactly the same route") && !out.includes("rc2-boxes"));

out = fns.rcTrailCardHtml({
  mate: false, hops: hops(["Chingay parade", "Penang", "Crazy Rich Asians"]),
  otherTitles: ["Chingay parade", "Penang", "Michelle Yeoh"], onlyLabel: "Only you", baseIdx: 0,
  head: "You &middot; Teh C Siew Dai", stats: "4 clicks &middot; 0 hints &middot; 0:16 &middot; #1 today"
});
check("trail card header/stats", out.includes("Teh C Siew Dai") && out.includes("#1 today"));
check("trail markers", out.includes('rc2-tag same">Same') && out.includes('rc2-tag only">Only you'));
check("why card mockup", out.includes("Why are these linked?") && out.includes("Article link") &&
  out.includes("Penang &rarr; Crazy Rich Asians") && out.includes("<mark>Crazy Rich Asians</mark>") &&
  out.includes("Source: Penang") && out.includes("Wikipedia &#8599;"));
out = fns.rc2WhyHtml({ from: "Singapore Airlines", to: "Transport in Singapore", type: "see_also" });
check("see also badge honest", out.includes("See also") && out.includes("Listed under") &&
  out.includes("without a sentence explaining"));

out = fns.rcOverviewHtml(
  hops(["Jack Neo", "Singapore", "Trust Bank (Singapore)"]),
  hops(["Racial Harmony Day", "Singapore", "Singapore Marathon"]), "Matty");
check("different starts/finishes, never undefined",
  out.includes("Different starts") && out.includes("Different finishes") &&
  !out.includes("undefined"), out);
check("compare requires same puzzle endpoints",
  html.includes("rcSamePuzzleRoute(rcOwnRoute, r.route.hops)") &&
  html.includes("That route isn't available for today's puzzle."));
check("daily records key by puzzle date, not finish day",
  /function keyDateForRace\(race\) \{\s*return \(race && typeof race\.date === "string"/.test(html));

console.log(`compare-view ${passed}/${passed} pass`);
