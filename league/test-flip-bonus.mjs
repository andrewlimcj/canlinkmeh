#!/usr/bin/env node
// Flip bonus points tests: shadow preview pre-promotion, real +1
// from promotion date, frozen into Overall, join-halfway, league
// end, locked-board leak, tiebreak. Mock D1 over node:sqlite.
// Run: node league/test-flip-bonus.mjs
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const yesterday = addDays(today, -1);
let passed = 0;
function check(name, cond, extra) {
  if (!cond) { console.error("FAIL:", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 700)); process.exit(1); }
  passed++; console.log("ok -", name);
}
async function makeWorker(flipPromoteDate) {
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
  code = code.replace('const FLIP_BONUS_PROMOTE_DATE = "2026-12-20";',
    `const FLIP_BONUS_PROMOTE_DATE = "${flipPromoteDate}";`);
  const tmp = mkdtempSync(join(tmpdir(), "clm-fb-"));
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
const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      C = "cccccccccccccccccccccccccccccccc", D = "dddddddddddddddddddddddddddddddd";
async function joinSg(call, id, nick) {
  const r = await call("POST", "/league/singapore/join", { deviceId: id, nickname: nick, emoji: "laksa" });
  return r.data.league.id;
}
const rank = (call, id, clicks, mode) => call("POST", "/rank",
  { date: today, deviceId: id, clicks, hints: 0, timeSeconds: 60, ...(mode ? { mode } : {}) });

// ---- Shadow preview (promotion in future) ----
{
  const { db, call } = await makeWorker("2999-01-01");
  db.prepare("INSERT INTO experiments_whitelist (player_id) VALUES (?)").run(A);
  const sgId = await joinSg(call, A, "Alpha");
  await joinSg(call, B, "Bravo"); await joinSg(call, C, "Charlie");
  await rank(call, A, 4); await rank(call, B, 5);
  await rank(call, A, 4, "flip"); await rank(call, B, 5, "flip");
  // Whitelisted experimental viewer: preview badge, points unchanged.
  let r = await call("GET", `/league/board?id=${sgId}&deviceId=${A}&flipBonusExperimental=1`);
  const rowA = r.data.today.entries.find(e => e.isMe), rowB = r.data.today.entries.find(e => !e.isMe);
  check("preview flipBonus flagged", rowA.flipBonus === 1 && rowA.flipBonusPreview === true, rowA);
  check("preview points unchanged (shadow)", rowA.points === 2 && rowA.normalPoints === 2, rowA);
  check("preview shows other flip finisher", rowB.flipBonus === 1 && rowB.points === 1, rowB);
  check("preview overall has no bonus", r.data.overall.every(o => (o.flipBonus || 0) === 0), r.data.overall);
  // Other viewer without experimental flag: plain board.
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${B}`);
  check("non-experimental viewer unchanged", r.data.today.entries.every(e => e.flipBonus === 0 && !e.flipBonusPreview), r.data.today.entries);
  // Non-whitelisted viewer with flag: still plain (server checks whitelist).
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${B}&flipBonusExperimental=1`);
  check("non-whitelisted flag ignored", r.data.today.entries.every(e => e.flipBonus === 0), r.data.today.entries);
  // Locked viewer: no bonus/score leak.
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${C}&flipBonusExperimental=1`);
  check("locked viewer no entries", r.data.today.locked === true && r.data.today.entries.length === 0, r.data.today);
  check("locked payload leaks no flipBonus", !JSON.stringify(r.data.today).includes("flipBonus"), r.data.today);
}

// ---- Promoted today: real +1 provisional, frozen yesterday, pre-promotion flip excluded ----
{
  const { db, call } = await makeWorker(today);
  const sgId = await joinSg(call, A, "Alpha");
  await joinSg(call, B, "Bravo"); await joinSg(call, D, "Delta");
  // A and B joined yesterday; D joined today (halfway).
  db.prepare("UPDATE league_members SET joined_on=? WHERE player_id IN (?,?)").run(yesterday, A, B);
  const ins = db.prepare("INSERT INTO rankings (date,mode,player_id,clicks,hints,time_seconds,submitted_at) VALUES (?,?,?,?,0,60,?)");
  // Yesterday (pre-promotion): A normal win + flip, B normal. Flip must NOT bonus.
  ins.run(yesterday, "normal", A, 4, 1); ins.run(yesterday, "normal", B, 5, 2);
  ins.run(yesterday, "flip", A, 4, 3);
  // D flip yesterday before joining: must never count.
  ins.run(yesterday, "flip", D, 4, 4);
  await rank(call, A, 4); await rank(call, B, 5);
  await rank(call, A, 4, "flip");
  let r = await call("GET", `/league/board?id=${sgId}&deviceId=${A}`);
  const rowA = r.data.today.entries.find(e => e.isMe), rowB = r.data.today.entries.find(e => e.nickname === "Bravo");
  check("promoted today display Normal-only, totalPoints includes +1", rowA.points === 2 && rowA.normalPoints === 2 && rowA.flipBonus === 1 && rowA.totalPoints === 3 && !rowA.flipBonusPreview, rowA);
  check("promoted no-flip member no bonus", rowB.points === 1 && rowB.flipBonus === 0, rowB);
  const ovA = r.data.overall.find(o => o.isMe), ovD = r.data.overall.find(o => o.nickname === "Delta");
  check("overall frozen yesterday excludes pre-promotion flip", ovA.points === 2 && ovA.flipBonus === 0, ovA);
  check("join-halfway yesterday flip excluded", ovD.points === 0 && ovD.flipBonus === 0, ovD);
}

// ---- Frozen bonus + tiebreak + league end (promotion = yesterday) ----
{
  const { db, call } = await makeWorker(yesterday);
  const sgId = await joinSg(call, A, "Alpha");
  await joinSg(call, B, "Bravo");
  db.prepare("UPDATE league_members SET joined_on=?").run(yesterday);
  const ins = db.prepare("INSERT INTO rankings (date,mode,player_id,clicks,hints,time_seconds,submitted_at) VALUES (?,?,?,?,0,60,?)");
  // Yesterday: B wins normal (2pts), A second (1pt) + flip bonus (+1) = tie 2-2.
  // Tiebreak: daily wins first, so B (1 win) ranks above A.
  ins.run(yesterday, "normal", B, 4, 1); ins.run(yesterday, "normal", A, 5, 2);
  ins.run(yesterday, "flip", A, 4, 3);
  await rank(call, A, 4);
  let r = await call("GET", `/league/board?id=${sgId}&deviceId=${A}`);
  const ov = r.data.overall;
  check("frozen flip bonus in overall points", ov.find(o => o.isMe).points === 2 && ov.find(o => o.isMe).flipBonus === 1, ov);
  check("tiebreak wins before nickname", ov[0].nickname === "Bravo" && ov[1].nickname === "Alpha", ov);
  check("yesterdayPoints includes flip bonus", ov.find(o => o.isMe).yesterdayPoints === 2, ov);
  // League ended yesterday: final standings include the bonus.
  db.prepare("UPDATE leagues SET ends_on=? WHERE id=?").run(yesterday, sgId);
  r = await call("GET", `/league/board?id=${sgId}&deviceId=${A}`);
  check("finished league includes frozen bonus", r.data.league.status === "finished" &&
    r.data.overall.find(o => o.isMe).points === 2, r.data.overall);
  // Upcoming league: no scores, no bonus.
  const upId = "test-upcoming";
  db.prepare("INSERT INTO leagues (id,kind,name,invite_code,creator_id,duration_days,starts_on,ends_on,created_at,rematch_of) VALUES (?,?,?,?,NULL,7,?,?,?,NULL)")
    .run(upId, "friends", "Future League", "CODE1234", addDays(today, 1), addDays(today, 7), Date.now());
  db.prepare("INSERT INTO league_members (league_id,player_id,nickname,nickname_key,emoji,joined_on,joined_at) VALUES (?,?,?,?,?,?,?)")
    .run(upId, A, "Alpha", "alpha", "laksa", today, Date.now());
  r = await call("GET", `/league/board?id=${upId}&deviceId=${A}`);
  check("upcoming league zero points", r.data.league.status === "upcoming" &&
    r.data.overall[0].points === 0 && (r.data.overall[0].flipBonus || 0) === 0, r.data);
}
console.log(`\nAll ${passed} flip-bonus checks passed.`);
