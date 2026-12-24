#!/usr/bin/env node
// History sync (25 Dec 2026, Andrew only): grant-scoped GET /rank/mine
// + additive-only frontend merge. Run: node league/test-history-sync.mjs
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
const here = dirname(fileURLToPath(import.meta.url));
let passed = 0;
function check(name, cond, extra) {
  if (!cond) { console.error("FAIL:", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 700)); process.exit(1); }
  passed++; console.log("ok -", name);
}

// ---- Worker: only granted device gets rows ----
{
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(join(here, "..", "d1-migration", "schema.sql"), "utf8"));
  db.exec(readFileSync(join(here, "schema-league.sql"), "utf8"));
  db.exec(readFileSync(join(here, "..", "analytics", "schema.sql"), "utf8"));
  const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  db.prepare("INSERT INTO rankings (date,mode,player_id,clicks,hints,time_seconds,submitted_at) VALUES (?,?,?,?,?,?,?)")
    .run("2026-12-24", "normal", A, 5, 0, 17, 123);
  db.prepare("INSERT INTO rankings (date,mode,player_id,clicks,hints,time_seconds,submitted_at) VALUES (?,?,?,?,?,?,?)")
    .run("2026-12-24", "flip", A, 4, 0, 27, 124);
  db.prepare("INSERT INTO rankings (date,mode,player_id,clicks,hints,time_seconds,submitted_at) VALUES (?,?,?,?,?,?,?)")
    .run("2026-12-24", "normal", B, 4, 0, 14, 125);
  db.prepare("INSERT INTO history_sync_grants (player_id,created_at,expires_at) VALUES (?,?,NULL)").run(A, 1);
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
  const tmp = mkdtempSync(join(tmpdir(), "clm-sync-"));
  const path = join(tmp, "worker.mjs");
  writeFileSync(path, readFileSync(join(here, "..", "worker-d1-league.js"), "utf8"));
  const worker = (await import(pathToFileURL(path).href)).default;
  const env = { DB: mockDB, FEEDBACK_ADMIN_KEY: "test" };
  const get = async (p) => {
    const res = await worker.fetch(new Request("https://worker.test" + p), env, {});
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  let r = await get("/rank/mine?deviceId=" + A);
  check("granted device active with own rows only", r.data.active === true && r.data.entries.length === 2 &&
    r.data.entries[0].clicks === 4 && r.data.entries[1].clicks === 5, r);
  r = await get("/rank/mine?deviceId=" + B);
  check("ungranted device gets nothing", r.data.active === false && r.data.entries.length === 0, r);
  r = await get("/rank/mine?deviceId=nope");
  check("invalid device gets nothing", r.data.active === false && r.data.entries.length === 0, r);
  db.prepare("UPDATE history_sync_grants SET expires_at=? WHERE player_id=?").run(Date.now() - 1000, A);
  r = await get("/rank/mine?deviceId=" + A);
  check("expired grant gets nothing", r.data.active === false && r.data.entries.length === 0, r);
}

// ---- Frontend merge: additive only ----
{
  const html = readFileSync(join(here, "..", "index.html"), "utf8");
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
  check("inline scripts parse", true);
  check("version bumped", html.includes('APP_VERSION = "2026-12-25-1"'));
  const start = html.indexOf("function mergeServerHistoryEntries(");
  let depth = 0, end = -1;
  for (let i = html.indexOf("{", start); i < html.length; i++) {
    if (html[i] === "{") depth++;
    if (html[i] === "}" && --depth === 0) { end = i + 1; break; }
  }
  const fn = html.slice(start, end);
  let history = [{ date: "2026-12-23", mode: "normal", start: "CapitaLand", target: "Build-to-Order", clicks: 4, timeMs: 21000, hints: 0, outcome: "finished" }];
  const officials = {}, bests = {}, confirmed = [];
  const ctx = {
    allPuzzles: [
      { date: "2026-12-23", start: "CapitaLand", end: "Build-to-Order", route: ["CapitaLand", "Build-to-Order"] },
      { date: "2026-12-24", start: "Bugis Junction", end: "Mark Lee", route: ["Bugis Junction", "Mark Lee"] },
      { date: "2026-12-26", start: "Future", end: "Later", route: ["Future", "Later"] },
    ],
    sgTodayKey: () => "2026-12-25",
    loadHistory: () => history.slice(),
    saveHistoryList: (l) => { history = l; },
    loadOfficial: (race) => officials[race.date + race.start] || null,
    saveOfficial: (race, result) => { officials[race.date + race.start] = result; },
    loadBest: (race) => bests[race.date + race.start] || null,
    saveBest: (race, result) => { bests[race.date + race.start] = result; },
    flipRaceForEntry: (entry, id) => ({ id, mode: "flip", date: entry.date, start: entry.end, target: entry.start }),
    markRankConfirmed: (d, m) => confirmed.push(d + ":" + m),
  };
  vm.createContext(ctx);
  vm.runInContext(fn + "; this.merge = mergeServerHistoryEntries;", ctx);
  const changed = ctx.merge([
    { date: "2026-12-24", mode: "normal", clicks: 5, hints: 0, timeSeconds: 17, submittedAt: 999 },
    { date: "2026-12-24", mode: "flip", clicks: 4, hints: 0, timeSeconds: 27, submittedAt: 1000 },
    { date: "2026-12-23", mode: "normal", clicks: 9, hints: 9, timeSeconds: 99 }, // must not overwrite local
    { date: "2026-12-26", mode: "normal", clicks: 4, hints: 0, timeSeconds: 10 }, // future: skip
    { date: "2026-12-24", mode: "bogus", clicks: 4, hints: 0, timeSeconds: 10 },
    { date: "2026-12-24", mode: "normal", clicks: 99, hints: 0, timeSeconds: 10 },
  ]);
  check("merge changed something", changed > 0, changed);
  const thu = history.filter((h) => h.date === "2026-12-24");
  check("Thu normal+flip backfilled", thu.length === 2 && thu.some((h) => h.mode === "normal" && h.clicks === 5) &&
    thu.some((h) => h.mode === "flip" && h.clicks === 4 && h.start === "Mark Lee"), history);
  const wed = history.find((h) => h.date === "2026-12-23");
  check("existing local entry untouched", wed.clicks === 4 && wed.hints === 0, wed);
  check("no future entry", !history.some((h) => h.date === "2026-12-26"), history);
  check("official+best seeded Thu", !!officials["2026-12-24Bugis Junction"] && !!bests["2026-12-24Mark Lee"], { officials, bests });
  check("rank confirmed marked", confirmed.includes("2026-12-24:normal") && confirmed.includes("2026-12-24:flip"), confirmed);
  const again = ctx.merge([{ date: "2026-12-24", mode: "normal", clicks: 5, hints: 0, timeSeconds: 17 }]);
  check("idempotent second merge", again === 0 && history.filter((h) => h.date === "2026-12-24").length === 2, { again, history });
}
console.log(`\n${passed} checks passed`);
