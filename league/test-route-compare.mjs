#!/usr/bin/env node
// Route compare + server-side Today lock tests. Mock D1 over node:sqlite.
// Run: node league/test-route-compare.mjs
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
let passed = 0;
function check(name, cond, extra) {
  if (!cond) { console.error("FAIL:", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 600)); process.exit(1); }
  passed++; console.log("ok -", name);
}
async function makeWorker(promoteDate) {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(here, "..", "d1-migration", "schema.sql"), "utf8"));
  db.exec(readFileSync(join(here, "schema-league.sql"), "utf8"));
  db.exec(readFileSync(join(here, "..", "analytics", "schema.sql"), "utf8"));
  const stmt = (sql, params = []) => ({
    bind: (...v) => stmt(sql, v),
    async first() { const r = db.prepare(sql).get(...params); return r === undefined ? null : r; },
    async all() {
      const st = db.prepare(sql);
      if (/^\s*(SELECT|WITH)/i.test(sql)) return { results: st.all(...params), meta: { changes: 0 } };
      const info = st.run(...params); return { results: [], meta: { changes: Number(info.changes) } };
    },
    async run() { const info = db.prepare(sql).run(...params); return { success: true, meta: { changes: Number(info.changes) } }; },
  });
  const mockDB = { prepare: (sql) => stmt(sql), async batch(ss) { const out = []; for (const s of ss) out.push(await s.all()); return out; } };
  let code = readFileSync(join(here, "..", "worker-d1-league.js"), "utf8");
  if (promoteDate) code = code.replace('const ROUTE_COMPARE_PROMOTE_DATE = "2026-12-21";',
    `const ROUTE_COMPARE_PROMOTE_DATE = "${promoteDate}";`);
  const tmp = mkdtempSync(join(tmpdir(), "clm-rc-"));
  const path = join(tmp, "worker.mjs"); writeFileSync(path, code);
  const worker = (await import(pathToFileURL(path).href)).default;
  const env = { DB: mockDB, FEEDBACK_ADMIN_KEY: "test" };
  const call = async (method, path, body) => {
    const res = await worker.fetch(new Request("https://worker.test" + path, {
      method, headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) }), env, {});
    const text = await res.text(); let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  return { db, call };
}
// Routes must start/end at today's banked puzzle endpoints: the
// Worker rejects wrong-puzzle routes (cross-midnight finish,
// 31 Dec 2026). Dates beyond the bank are not endpoint-checked.
const puzzles = JSON.parse(readFileSync(join(here, "..", "assets", "puzzles.json"), "utf8"));
const todayPuzzle = puzzles.find(p => p.date === today);
const startTitle = todayPuzzle ? todayPuzzle.route[0] : "Page 0";
const finishTitle = todayPuzzle ? todayPuzzle.route[todayPuzzle.route.length - 1] : null;
const route = (n) => ({ v: 1, hops: Array.from({ length: n }, (_, i) => ({
  from: i === 0 ? startTitle : "Page " + i,
  to: i === n - 1 && finishTitle ? finishTitle : "Page " + (i + 1),
  type: i === n - 1 ? "see_also" : "body",
  section: "Introduction", snippet: "Page " + i + " links to Page " + (i + 1) + " here.", anchor: "Page " + (i + 1) })) });
const wrongRoute = (n) => ({ v: 1, hops: Array.from({ length: n }, (_, i) => ({
  from: "Yesterday Start " + i, to: "Yesterday Start " + (i + 1), type: "body",
  snippet: "Yesterday route hop " + i + "." })) });
const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      C = "cccccccccccccccccccccccccccccccc", D = "dddddddddddddddddddddddddddddddd";

// ---- Experimental phase (promotion date in future relative to today) ----
{
  const { db, call } = await makeWorker("2999-01-01");
  db.prepare("INSERT INTO experiments_whitelist (player_id) VALUES (?)").run(A);
  db.prepare("INSERT INTO experiments_whitelist (player_id) VALUES (?)").run(B);
  let r = await call("POST", "/league/singapore/join", { deviceId: A, nickname: "Alpha", emoji: "laksa" });
  const sgId = r.data.league.id;
  await call("POST", "/league/singapore/join", { deviceId: B, nickname: "Bravo", emoji: "merlion" });
  await call("POST", "/league/singapore/join", { deviceId: C, nickname: "Charlie", emoji: "durian" });
  // A finishes with experimental opt-in + route; B finishes without opt-in.
  r = await call("POST", "/rank", { date: today, deviceId: A, clicks: 5, hints: 0, timeSeconds: 60, route: route(5), routeCompareExperimental: true });
  check("exp opt-in route stored", r.data.routeStored === true, r.data);
  r = await call("POST", "/rank", { date: today, deviceId: B, clicks: 6, hints: 0, timeSeconds: 70, route: route(6) });
  check("exp off route not stored", r.data.routeStored === false, r.data);
  // Locked viewer C: no scores/routes/snippets anywhere in payload.
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${C}&routeCompare=1&routeCompareExperimental=1`);
  check("locked board flag + count", r.data.today.locked === true && r.data.today.finishedCount === 2, r.data.today);
  check("locked board no entries/notPlayed", r.data.today.entries.length === 0 && r.data.today.notPlayed.length === 0);
  check("locked payload leaks no route/snippet/score", !/Page 1|links to|clicks/.test(JSON.stringify(r.data.today)), r.data.today);
  // Unlocked finisher A with routeCompare: sees entries, own route, B hasRoute false.
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${A}&routeCompare=1&routeCompareExperimental=1`);
  check("unlocked board entries", r.data.today.locked === false && r.data.today.entries.length === 2, r.data.today);
  const rowA = r.data.today.entries.find(e => e.isMe), rowB = r.data.today.entries.find(e => !e.isMe);
  check("own route present", rowA.hasRoute === true && rowA.route.hops.length === 5, rowA);
  check("exp-off member no route", rowB.hasRoute === false && !rowB.route, rowB);
  // Without routeCompare param: no route data (board unchanged).
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${A}`);
  check("no routeCompare param, no routes", !("hasRoute" in r.data.today.entries[0]), r.data.today.entries[0]);
  // Validation: hop/click mismatch, oversized snippet, oversized title, past date.
  r = await call("POST", "/league/route-share-pref", { deviceId: A, sharing: true, route: route(4), routeCompareExperimental: true });
  check("hop/click mismatch rejected", r.data.routeStored === false, r.data);
  const big = route(5); big.hops[0].snippet = "x".repeat(241);
  r = await call("POST", "/league/route-share-pref", { deviceId: A, sharing: true, route: big, routeCompareExperimental: true });
  check("oversized snippet rejected", r.data.routeStored === false, r.data);
  const bigT = route(5); bigT.hops[0].to = "y".repeat(161); bigT.hops[1].from = bigT.hops[0].to;
  r = await call("POST", "/league/route-share-pref", { deviceId: A, sharing: true, route: bigT, routeCompareExperimental: true });
  check("oversized title rejected", r.data.routeStored === false, r.data);
  r = await call("POST", "/rank", { date: "2026-12-19", deviceId: D, clicks: 5, hints: 0, timeSeconds: 60, route: route(5), routeCompareExperimental: true });
  check("past date submission rejected", r.status === 400, r.data);
  // Give-up unlock for C.
  r = await call("POST", "/league/today-unlock", { deviceId: C });
  check("today-unlock ok", r.data.ok === true, r.data);
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${C}&routeCompare=1&routeCompareExperimental=1`);
  check("give-up unlocks board", r.data.today.locked === false && r.data.today.entries.length === 2, r.data.today);
  // Opt-out deletes routes and blocks re-share until back on.
  r = await call("POST", "/league/route-share-pref", { deviceId: A, sharing: false });
  check("opt-out ok", r.data.sharing === false, r.data);
  const n = db.prepare("SELECT COUNT(*) c FROM shared_routes WHERE player_id=?").get(A).c;
  check("opt-out deleted routes", Number(n) === 0, n);
  r = await call("POST", "/league/route-share-pref", { deviceId: A, sharing: true, route: route(5), routeCompareExperimental: true });
  check("opt back in stores route", r.data.routeStored === true, r.data);
}
// ---- Promoted phase (promotion date = today) ----
{
  const { call } = await makeWorker(today);
  let r = await call("POST", "/league/singapore/join", { deviceId: A, nickname: "Alpha", emoji: "laksa" });
  const sgId = r.data.league.id;
  await call("POST", "/league/singapore/join", { deviceId: B, nickname: "Bravo", emoji: "merlion" });
  r = await call("POST", "/rank", { date: today, deviceId: A, clicks: 5, hints: 0, timeSeconds: 60, route: route(5) });
  check("promoted default sharing stores route (no exp flag)", r.data.routeStored === true, r.data);
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${B}&routeCompare=1`);
  check("promoted locked viewer still locked", r.data.today.locked === true && r.data.today.entries.length === 0, r.data.today);
  await call("POST", "/rank", { date: today, deviceId: B, clicks: 6, hints: 0, timeSeconds: 70, route: route(6) });
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${B}&routeCompare=1`);
  const rowA = r.data.today.entries.find(e => !e.isMe);
  check("promoted member route visible to finisher", rowA.hasRoute === true && rowA.route.hops.length === 5, rowA);
}
// ---- Wrong-puzzle route (cross-midnight finish, 31 Dec 2026) ----
{
  const { db, call } = await makeWorker(today);
  let r = await call("POST", "/league/singapore/join", { deviceId: A, nickname: "Alpha", emoji: "laksa" });
  const sgId = r.data.league.id;
  await call("POST", "/league/singapore/join", { deviceId: B, nickname: "Bravo", emoji: "merlion" });
  await call("POST", "/league/singapore/join", { deviceId: C, nickname: "Charlie", emoji: "durian" });
  // A submits today's score carrying yesterday's route: score
  // lands, route is not stored under today.
  r = await call("POST", "/rank", { date: today, deviceId: A, clicks: 5, hints: 0, timeSeconds: 60, route: wrongRoute(5) });
  check("wrong-puzzle route not stored, score kept", r.status === 200 && r.data.routeStored === false && r.data.rank >= 1, r.data);
  check("no shared_routes row for wrong-puzzle route",
    Number(db.prepare("SELECT COUNT(*) c FROM shared_routes WHERE player_id=?").get(A).c) === 0);
  // B finishes properly; C's wrong route is planted directly in
  // D1 (already-stored legacy row) — board must hide it.
  await call("POST", "/rank", { date: today, deviceId: B, clicks: 6, hints: 0, timeSeconds: 70, route: route(6) });
  await call("POST", "/rank", { date: today, deviceId: C, clicks: 7, hints: 0, timeSeconds: 80 });
  db.prepare("INSERT INTO shared_routes (date, mode, player_id, route_json, submitted_at) VALUES (?, 'normal', ?, ?, ?)")
    .run(today, C, JSON.stringify(wrongRoute(7)), Date.now());
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${B}&routeCompare=1`);
  const rowA = r.data.today.entries.find(e => e.nickname === "Alpha");
  const rowC = r.data.today.entries.find(e => e.nickname === "Charlie");
  check("board hides wrong-puzzle routes, scores intact",
    rowA.hasRoute === false && !rowA.route && rowA.clicks === 5 &&
    rowC.hasRoute === false && !rowC.route && rowC.clicks === 7, r.data.today.entries);
  check("board payload has no yesterday route", !/Yesterday Start/.test(JSON.stringify(r.data)));
}
console.log("\nAll " + passed + " route-compare checks passed.");
