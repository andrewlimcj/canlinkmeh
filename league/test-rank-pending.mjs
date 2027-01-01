#!/usr/bin/env node
// Daniel/subzones score-erasure regression tests (20 Dec 2026):
// 7s known-route finish rejected by 2s/click guard, silently
// dropped, then erased by reset hack. Covers relaxed guard,
// pending submission retry, never-confirmed resubmit (no erase),
// confirmed-then-admin-deleted reset.
// Run: node league/test-rank-pending.mjs
import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
const here = dirname(fileURLToPath(import.meta.url));
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
let passed = 0;
function check(name, cond, extra) {
  if (!cond) { console.error("FAIL:", name, extra === undefined ? "" : JSON.stringify(extra).slice(0, 700)); process.exit(1); }
  passed++; console.log("ok -", name);
}

// ---- Worker time guard ----
{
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
  const tmp = mkdtempSync(join(tmpdir(), "clm-rank-"));
  const path = join(tmp, "worker.mjs");
  writeFileSync(path, readFileSync(join(here, "..", "worker-d1-league.js"), "utf8"));
  const worker = (await import(pathToFileURL(path).href)).default;
  const env = { DB: mockDB, FEEDBACK_ADMIN_KEY: "test" };
  const call = async (body) => {
    const res = await worker.fetch(new Request("https://worker.test/rank", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), env, {});
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", C = "cccccccccccccccccccccccccccccccc";
  // Daniel: 4 clicks in 7s (today's minima are 4/4; on later
  // banked days use max(4, min) clicks, time = clicks + 3).
  const code = readFileSync(join(here, "..", "worker-d1-league.js"), "utf8");
  const minM = code.match(new RegExp('"' + today + '": \\{ normal: (\\d+), flip: (\\d+) \\}'));
  const clicks = Math.max(4, minM ? Number(minM[1]) : 4);
  let r = await call({ date: today, deviceId: A, clicks, hints: 0, timeSeconds: clicks + 3 });
  check("fast known-route finish accepted (Daniel 4 clicks/7s)", r.status === 200 && r.data.rank === 1, r);
  r = await call({ date: today, deviceId: A, clicks, hints: 0, timeSeconds: clicks + 3 });
  check("retry duplicate idempotent, existing rank returned", r.status === 200 && r.data.duplicate === true && r.data.rank === 1, r);
  r = await call({ date: today, deviceId: B, clicks, hints: 0, timeSeconds: clicks - 1 });
  check("scripted too-fast submission still rejected", r.status === 400 && /too fast/.test(r.data.error), r);
  const flipClicks = Math.max(4, minM ? Number(minM[2]) : 4);
  r = await call({ date: today, deviceId: C, clicks: flipClicks, hints: 0, timeSeconds: flipClicks + 3, mode: "flip" });
  check("fast Flip finish accepted too", r.status === 200 && r.data.mode === "flip", r);
}

// ---- Frontend pending / reset logic ----
const html = readFileSync(join(here, "..", "index.html"), "utf8");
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
function makeEnv({ fetchImpl, official, history, rankCache = {}, store = {} }) {
  const posts = [];
  let paintCount = 0;
  const localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  const ctx = {
    console, Promise, Date, JSON, Math, Object, Array, String, Number,
    window: { localStorage, addEventListener: () => {} },
    localStorage,
    sgTodayKey: () => today,
    RANK_LAUNCH_DATE: "2026-12-04",
    WORKER_URL: "https://worker.test",
    PENDING_RANK_KEY: "canlinkmeh:pending-rank:v1",
    RANK_CONFIRMED_KEY: "canlinkmeh:rank-confirmed:v1",
    HISTORY_KEY: "canlinkmeh:history:v1",
    RANK_ABSENT_RESET_MIN_AGE_MS: 5 * 60 * 1000,
    pendingRankInFlight: {},
    rankCache, rankAbsent: {}, rankOptimistic: {},
    submitBoardCache: null, localBoardSnapshot: null,
    flipRankSupported: true,
    currentPuzzle: { date: today, start: "PayNow", end: "PIE" },
    DAILY: { id: "daily", start: "PayNow", target: "PIE" },
    dailyFlipRace: () => ({ id: "daily", start: "PIE", target: "PayNow" }),
    state: { routeHops: [] },
    getDeviceId: () => "dddddddddddddddddddddddddddddddd",
    rcFeatureOn: () => false, rcShareOn: () => true, rcPromoted: () => false, rcExpOn: () => false,
    loadOfficial: () => official,
    loadHistory: () => history,
    saveHistoryList: (list) => { ctx._savedHistory = list; },
    officialKeyForRace: (r) => "official:" + r.start + "->" + r.target,
    bestKeyForRace: (r) => "best:" + r.start + "->" + r.target,
    gaveUpKeyForRace: (r) => "gaveup:" + r.start + "->" + r.target,
    saveRankCache: () => {},
    paintFinishRank: () => { paintCount++; },
    paintRankPills: () => {},
    refreshDailyShareCard: () => {},
    onFinishRankServer: () => {},
    parseRankResponse: (d) => (d && typeof d.rank === "number" ? { rank: d.rank, total: d.total, top: d.top || [] } : null),
    retryGetRankAfterSubmit: () => Promise.resolve(null),
    fetch: (url, opts) => { posts.push(JSON.parse(opts.body)); return fetchImpl(url, opts); },
  };
  vm.createContext(ctx);
  vm.runInContext([
    "rankModeNorm", "rankCacheKey", "loadRankStore", "saveRankStore",
    "pendingRankFor", "savePendingRank", "clearPendingRank",
    "rankWasConfirmed", "markRankConfirmed", "clearRankConfirmed",
    "retryPendingRankSubmissions", "storedRecordSavedAt",
    "maybeResetTodayAttemptIfRankAbsent", "submitRankForOfficial",
  ].map(extract).join("\n"), ctx);
  return { ctx, store, posts, paint: () => paintCount };
}
const old = Date.now() - 10 * 60 * 1000;
const okFetch = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ rank: 1, total: 5, top: [] }) });

// Rejected submission: pending stored, message painted, not silent.
{
  const { ctx, store, paint } = makeEnv({
    fetchImpl: () => Promise.resolve({ ok: false, status: 400, json: () => Promise.resolve({ error: "That time is too fast for that many clicks" }) }),
    official: null, history: [],
  });
  const snap = await ctx.submitRankForOfficial(today, 4, 0, 7000, "normal");
  check("rejected submission returns null", snap === null);
  const pending = ctx.pendingRankFor(today, "normal");
  check("rejected submission kept as pending with error", !!pending && pending.body.clicks === 4 && /too fast/.test(pending.lastError), pending);
  check("rejection surfaced (finish card repainted)", paint() > 0);
  // Retry on Home/reconnect succeeds and clears pending.
  ctx.fetch = (url, opts) => okFetch();
  await ctx.retryPendingRankSubmissions(true);
  await new Promise((r) => setTimeout(r, 10));
  check("pending retry clears after success", ctx.pendingRankFor(today, "normal") === null);
  check("retry success marks rank confirmed", ctx.rankWasConfirmed(today, "normal") === true);
}

// Daniel scenario: never-confirmed local attempt, rank absent.
// Must NOT erase; must resubmit local result.
{
  const store = {
    "official:PayNow->PIE": JSON.stringify({ outcome: "finished", clicks: 4, hints: 0, timeMs: 7000, savedAt: old }),
    "canlinkmeh:history:v1": JSON.stringify([{ date: today, mode: "normal", outcome: "finished", start: "PayNow", target: "PIE", clicks: 4, hints: 0, timeMs: 7000, savedAt: old }]),
  };
  const official = { outcome: "finished", clicks: 4, hints: 0, timeMs: 7000, routeHops: null };
  const history = [{ date: today, mode: "normal", outcome: "finished", start: "PayNow", target: "PIE", clicks: 4, hints: 0, timeMs: 7000 }];
  const { ctx, posts } = makeEnv({ fetchImpl: okFetch, official, history, store });
  const reset = ctx.maybeResetTodayAttemptIfRankAbsent(today, "normal", false);
  await new Promise((r) => setTimeout(r, 10));
  check("never-confirmed attempt NOT erased", reset === false && !!store["official:PayNow->PIE"]);
  check("never-confirmed attempt resubmitted (4 clicks, 7s)", posts.length === 1 && posts[0].clicks === 4 && posts[0].timeSeconds === 7, posts);
  check("resubmit success confirms rank", ctx.rankWasConfirmed(today, "normal") === true);
}

// Andrew admin-delete flow: confirmed rank, then absent -> reset.
{
  const store = {
    "official:PayNow->PIE": JSON.stringify({ outcome: "finished", clicks: 4, hints: 0, timeMs: 25000, savedAt: old }),
    "canlinkmeh:rank-confirmed:v1": JSON.stringify({ [today]: { rank: 1, total: 4, confirmedAt: old } }),
  };
  const official = { outcome: "finished", clicks: 4, hints: 0, timeMs: 25000, routeHops: null };
  const history = [{ date: today, mode: "normal", outcome: "finished", start: "PayNow", target: "PIE", clicks: 4, hints: 0, timeMs: 25000 }];
  const { ctx } = makeEnv({ fetchImpl: okFetch, official, history, store, rankCache: { [today]: { rank: 1, total: 4 } } });
  const reset = ctx.maybeResetTodayAttemptIfRankAbsent(today, "normal", true);
  check("confirmed-then-deleted resets for replay", reset === true && !store["official:PayNow->PIE"]);
  check("reset clears confirmed record", ctx.rankWasConfirmed(today, "normal") === false || !JSON.parse(store["canlinkmeh:rank-confirmed:v1"] || "{}")[today]);
  check("reset removes today history entry", Array.isArray(ctx._savedHistory) && ctx._savedHistory.length === 0);
}


// Stale-pair history entry dated today (1 Jan 2027): never submit
// its stats under today; clear it so the day is playable.
{
  const store = {
    "canlinkmeh:history:v1": JSON.stringify([{ date: today, mode: "normal", outcome: "finished", start: "Jack Neo", target: "Trust Bank", clicks: 4, hints: 4, timeMs: 11000, savedAt: old }]),
  };
  const history = [{ date: today, mode: "normal", outcome: "finished", start: "Jack Neo", target: "Trust Bank", clicks: 4, hints: 4, timeMs: 11000 }];
  const { ctx, posts } = makeEnv({ fetchImpl: okFetch, official: null, history, store });
  const reset = ctx.maybeResetTodayAttemptIfRankAbsent(today, "normal", false);
  await new Promise((r) => setTimeout(r, 10));
  check("stale-pair today entry NOT submitted", posts.length === 0, posts);
  check("stale-pair today entry cleared for replay", reset === true && Array.isArray(ctx._savedHistory) && ctx._savedHistory.length === 0);
}

console.log(`\n${passed} checks passed`);
