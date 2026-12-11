#!/usr/bin/env node
// Local test harness for ../worker-d1.js. No production access: the D1
// binding is mocked over node:sqlite with the real schema.sql applied.
// Run: node d1-migration/test-worker-d1.mjs   (from the canlinkmeh folder)
// Exits non-zero on the first failed assertion.

import { DatabaseSync } from "node:sqlite";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(":memory:");
db.exec(readFileSync(join(here, "..", "d1-migration", "schema.sql"), "utf8"));
db.exec(readFileSync(join(here, "schema-league.sql"), "utf8"));
db.exec(readFileSync(join(here, "..", "analytics", "schema.sql"), "utf8"));

// --- Mock D1 binding -----------------------------------------------------
function makeStatement(sql, params = []) {
  return {
    bind(...values) {
      return makeStatement(sql, values);
    },
    async first() {
      const row = db.prepare(sql).get(...params);
      return row === undefined ? null : row;
    },
    async all() {
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|WITH)/i.test(sql) || /RETURNING/i.test(sql)) {
        return { results: stmt.all(...params), meta: { changes: 0 } };
      }
      const info = stmt.run(...params);
      return { results: [], meta: { changes: Number(info.changes) } };
    },
    async run() {
      const info = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(info.changes) } };
    },
    _sql: sql,
    _params: params,
  };
}
const mockDB = {
  prepare(sql) {
    return makeStatement(sql);
  },
  async batch(statements) {
    db.exec("BEGIN");
    try {
      const out = [];
      for (const stmt of statements) out.push(await stmt.all());
      db.exec("COMMIT");
      return out;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  },
};

// worker-d1-league.js is an ES module with no package.json type; import a
// temporary .mjs copy so Node loads it as one.
const tmp = mkdtempSync(join(tmpdir(), "canlinkmeh-d1-test-"));
const workerPath = join(tmp, "worker-d1.mjs");
writeFileSync(workerPath, readFileSync(join(here, "..", "worker-d1-league.js"), "utf8"));
const worker = (await import(pathToFileURL(workerPath).href)).default;

const env = { DB: mockDB, FEEDBACK_ADMIN_KEY: "test-admin-key" };
let passed = 0;
function check(name, condition, extra) {
  if (!condition) {
    console.error("FAIL:", name, extra === undefined ? "" : JSON.stringify(extra));
    process.exit(1);
  }
  passed += 1;
  console.log("ok -", name);
}
async function call(method, path, { body, headers = {} } = {}) {
  const res = await worker.fetch(
    new Request("https://worker.test" + path, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    {}
  );
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* leave null */ }
  return { status: res.status, data };
}
const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Singapore", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());
const DEV_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DEV_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const DEV_C = "cccccccccccccccccccccccccccccccc";

// Stats on an empty DB.
let r = await call("GET", "/stats");
check("stats empty", r.status === 200 && r.data.totalPlays === 0 && r.data.date === today, r);

// Plays: same device twice counts once unique; second device adds one.
r = await call("POST", "/play", { body: { kind: "daily", deviceId: DEV_A } });
check("play A1", r.data.totalPlays === 1 && r.data.totalUnique === 1 && r.data.uniqueToday === 1, r);
r = await call("POST", "/play", { body: { kind: "daily", deviceId: DEV_A } });
check("play A2 deduped unique", r.data.totalPlays === 2 && r.data.totalUnique === 1 && r.data.uniqueToday === 1, r);
r = await call("POST", "/play", { body: { kind: "tutorial", deviceId: DEV_B } });
check("play B", r.data.totalPlays === 3 && r.data.totalUnique === 2 && r.data.uniqueToday === 2 && r.data.kind === "tutorial", r);
// No deviceId: IP-hash fallback, deduped on repeat from same IP.
r = await call("POST", "/play", { body: {}, headers: { "CF-Connecting-IP": "203.0.113.9" } });
check("play IP fallback new", r.data.totalUnique === 3 && r.data.uniqueToday === 3, r);
r = await call("POST", "/play", { body: {}, headers: { "CF-Connecting-IP": "203.0.113.9" } });
check("play IP fallback deduped", r.data.totalUnique === 3 && r.data.uniqueToday === 3 && r.data.totalPlays === 5, r);
// Bad origin rejected.
r = await call("POST", "/play", { body: {}, headers: { Origin: "https://evil.example" } });
check("play bad origin 403", r.status === 403, r);

// History.
r = await call("GET", "/history");
check("history", r.data.days.length === 1 && r.data.days[0].plays === 5 && r.data.days[0].unique === 3, r);

// Rankings: ordering by clicks+hints, then clicks, then time.
r = await call("POST", "/rank", { body: { date: today, deviceId: DEV_A, clicks: 6, hints: 0, timeSeconds: 60 } });
check("rank A first", r.data.rank === 1 && r.data.total === 1 && r.data.mode === "normal" && r.data.top.length === 1, r);
r = await call("POST", "/rank", { body: { date: today, deviceId: DEV_B, clicks: 5, hints: 1, timeSeconds: 30 } });
check("rank B ahead on clicks tiebreak", r.data.rank === 1 && r.data.total === 2, r);
r = await call("POST", "/rank", { body: { date: today, deviceId: DEV_C, clicks: 5, hints: 0, timeSeconds: 90 } });
check("rank C best score", r.data.rank === 1 && r.data.total === 3, r);
r = await call("GET", "/rank?date=" + today + "&deviceId=" + DEV_A);
check("rank GET A is 3rd", r.data.rank === 3 && r.data.total === 3 && r.data.top[0].clicks === 5, r);
// Duplicate never overwrites.
r = await call("POST", "/rank", { body: { date: today, deviceId: DEV_A, clicks: 5, hints: 0, timeSeconds: 20 } });
check("rank duplicate kept out", r.data.duplicate === true && r.data.rank === 3 && r.data.total === 3, r);
// Flip board is separate; same device may enter both.
r = await call("POST", "/rank", { body: { date: today, deviceId: DEV_A, clicks: 5, hints: 0, timeSeconds: 80, mode: "flip" } });
check("rank flip separate", r.data.mode === "flip" && r.data.rank === 1 && r.data.total === 1, r);
r = await call("GET", "/rank?date=" + today + "&mode=flip");
check("rank flip GET", r.data.mode === "flip" && r.data.total === 1, r);
// Minimum-clicks + minimum-time guard: blatant fakes are rejected.
if (today <= "2026-12-13") {
  r = await call("POST", "/rank", { body: { date: today, deviceId: "dddddddddddddddddddddddddddddddd", clicks: 2, hints: 0, timeSeconds: 60 } });
  check("rank below minimum clicks 400", r.status === 400, r);
  r = await call("POST", "/rank?mode=flip", { body: { date: today, deviceId: "dddddddddddddddddddddddddddddddd", clicks: 1, hints: 0, timeSeconds: 60 } });
  check("rank flip below minimum clicks 400", r.status === 400, r);
}
r = await call("POST", "/rank", { body: { date: today, deviceId: "dddddddddddddddddddddddddddddddd", clicks: 5, hints: 0, timeSeconds: 5 } });
check("rank too fast per click 400", r.status === 400, r);
r = await call("GET", "/rank?date=" + today + "&mode=bogus");
check("rank bad mode 400", r.status === 400, r);
// Multi-day ranks.
r = await call("GET", "/rank?deviceId=" + DEV_A + "&dates=" + today + ",2026-12-03");
check("rank multi-day", r.data.days.length === 1 && r.data.days[0].rank === 3 && r.data.days[0].total === 3, r);
r = await call("GET", "/rank?deviceId=" + DEV_A + "&dates=" + today + "&mode=flip");
check("rank multi-day flip", r.data.days.length === 1 && r.data.days[0].rank === 1, r);
// Closed / pre-launch boards.
r = await call("POST", "/rank", { body: { date: "2026-12-03", deviceId: DEV_A, clicks: 3, hints: 0, timeSeconds: 30 } });
check("rank pre-launch 400", r.status === 400, r);

// Feedback lifecycle.
r = await call("POST", "/feedback", { body: { rating: 5, message: "Loved todays puzzle", name: "Tester" } });
check("feedback post", r.status === 200 && r.data.ok === true && typeof r.data.id === "string", r);
const feedbackId = r.data.id;
r = await call("POST", "/feedback", { body: { rating: 3, message: "A bit hard today" } });
check("feedback post 2", r.status === 200, r);
r = await call("GET", "/feedback");
check("feedback list", r.data.total === 2 && r.data.average === 4 && r.data.counts["5"] === 1 && r.data.counts["3"] === 1, r);
r = await call("DELETE", "/feedback?id=" + feedbackId);
check("feedback delete no key 401", r.status === 401, r);
r = await call("DELETE", "/feedback?id=" + feedbackId, { headers: { "X-Admin-Key": "test-admin-key" } });
check("feedback delete with key", r.status === 200 && r.data.ok === true, r);
r = await call("GET", "/feedback");
check("feedback after delete", r.data.total === 1, r);

// Experiments whitelist.
r = await call("GET", "/experiments?deviceId=" + DEV_A);
check("experiments not whitelisted", r.data.whitelisted === false, r);
r = await call("POST", "/admin/experiments-whitelist", { body: { deviceIds: [DEV_A] } });
check("whitelist post no key 401", r.status === 401, r);
r = await call("POST", "/admin/experiments-whitelist", {
  body: { deviceIds: [DEV_A, DEV_B] }, headers: { "X-Admin-Key": "test-admin-key" },
});
check("whitelist replace", r.status === 200 && r.data.count === 2, r);
r = await call("GET", "/experiments?deviceId=" + DEV_A);
check("experiments whitelisted", r.data.whitelisted === true, r);
r = await call("POST", "/admin/experiments-whitelist", {
  body: { deviceIds: [] }, headers: { "X-Admin-Key": "test-admin-key" },
});
check("whitelist cleared", r.data.count === 0, r);
r = await call("GET", "/experiments?deviceId=" + DEV_A);
check("experiments cleared", r.data.whitelisted === false, r);

// Admin rank lookup + delete (normal board: C, B, A).
r = await call("GET", "/admin/rank-device?date=" + today + "&rank=1");
check("admin rank-device no key 401", r.status === 401, r);
r = await call("GET", "/admin/rank-device?date=" + today + "&rank=1", {
  headers: { "X-Admin-Key": "test-admin-key" },
});
check("admin rank-device", r.data.deviceId === DEV_C && r.data.total === 3, r);
r = await call("DELETE", "/admin/rank?date=" + today + "&rank=2&deviceId=" + DEV_A, {
  headers: { "X-Admin-Key": "test-admin-key" },
});
check("admin rank delete mismatch 400", r.status === 400, r);
r = await call("DELETE", "/admin/rank?date=" + today + "&deviceId=" + DEV_B, {
  headers: { "X-Admin-Key": "test-admin-key" },
});
check("admin rank delete", r.data.ok === true && r.data.rank === 2 && r.data.total === 2 && !("deviceId" in r.data), r);
r = await call("GET", "/rank?date=" + today + "&deviceId=" + DEV_A);
check("rank A moves up after delete", r.data.rank === 2 && r.data.total === 2, r);
// Flip board untouched by normal-board delete.
r = await call("GET", "/rank?date=" + today + "&mode=flip");
check("flip untouched", r.data.total === 1, r);


// Funnel analytics + Andrew-only admin whitelist.
db.prepare("INSERT INTO admin_whitelist (player_id) VALUES (?)").run(DEV_A);
// Two journeys by the same device on the same day: journey 1 finishes,
// journey 2 starts and clicks but does not finish.
const JOURNEY_1 = "11111111-1111-4111-8111-111111111111";
const JOURNEY_2 = "22222222-2222-4222-8222-222222222222";
r = await call("POST", "/event", { body: { event: "home_view", deviceId: DEV_A, sessionId: JOURNEY_1 } });
check("event home_view", r.status === 200 && r.data.ok === true, r);
r = await call("POST", "/event", { body: { event: "play_start", deviceId: DEV_A, sessionId: JOURNEY_1, mode: "normal" } });
check("event play_start", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "first_click", deviceId: DEV_A, sessionId: JOURNEY_1, mode: "normal" } });
check("event first_click journey 1", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "second_click", deviceId: DEV_A, sessionId: JOURNEY_1, mode: "normal" } });
check("event second_click journey 1", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "finish", deviceId: DEV_A, sessionId: JOURNEY_1, mode: "normal", value: 60 } });
check("event finish", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "home_view", deviceId: DEV_A, sessionId: JOURNEY_2 } });
check("event home_view journey 2", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "play_start", deviceId: DEV_A, sessionId: JOURNEY_2, mode: "flip" } });
check("event play_start journey 2", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "first_click", deviceId: DEV_A, sessionId: JOURNEY_2, mode: "flip" } });
check("event first_click journey 2", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "second_click", deviceId: DEV_A, sessionId: JOURNEY_2, mode: "flip" } });
check("event second_click journey 2", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "play_start", deviceId: DEV_A, sessionId: JOURNEY_2, mode: "practice" } });
check("event practice start same Flip journey", r.status === 200, r);
// Extra journeys that must NOT inflate the linked Normal Daily funnel:
// practice and tutorial journeys from Home, a home-only journey, and
// a normal start with no home_view (which must not offset Home leak).
for (const [sessionId, mode, finishValue] of [
  ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "practice", 10],
  ["bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "tutorial", 20],
]) {
  r = await call("POST", "/event", { body: { event: "home_view", deviceId: DEV_A, sessionId } });
  r = await call("POST", "/event", { body: { event: "play_start", deviceId: DEV_A, sessionId, mode } });
  r = await call("POST", "/event", { body: { event: "first_click", deviceId: DEV_A, sessionId, mode } });
  r = await call("POST", "/event", { body: { event: "second_click", deviceId: DEV_A, sessionId, mode } });
  r = await call("POST", "/event", { body: { event: "finish", deviceId: DEV_A, sessionId, mode, value: finishValue } });
}
check("event practice/tutorial journeys", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "home_view", deviceId: DEV_A, sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" } });
check("event home-only journey", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "play_start", deviceId: DEV_A, sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", mode: "normal" } });
check("event normal start without home", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "first_click", deviceId: DEV_A, sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", mode: "normal" } });
check("event normal first click without home", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "restart", deviceId: DEV_A, sessionId: "bad session!" } });
check("event bad sessionId accepted as legacy", r.status === 200, r);
for (let i = 0; i < 3; i++) {
  r = await call("POST", "/event", { body: { event: "hint_used", deviceId: DEV_A, sessionId: JOURNEY_1, mode: "normal" } });
}
check("event hints journey 1", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "hint_used", deviceId: DEV_A, sessionId: JOURNEY_2, mode: "flip" } });
check("event hint journey 2", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "restart", deviceId: DEV_A, sessionId: JOURNEY_1, mode: "normal" } });
check("event restart journey 1", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "bogus", deviceId: DEV_A } });
check("event bogus 400", r.status === 400, r);
r = await call("GET", "/admin/check?deviceId=" + DEV_A);
check("admin check Andrew", r.data.admin === true, r);
r = await call("GET", "/admin/check?deviceId=" + DEV_B);
check("admin check other false", r.data.admin === false, r);
for (const ev of ["tutorial_start","tutorial_finish","flip_unlock","flip_play","invite_share","ranking_view","league_points_popup_dismissed"]) {
  r = await call("POST", "/event", { body: { event: ev, deviceId: DEV_A, sessionId: JOURNEY_1 } });
  check("event " + ev, r.status === 200 && r.data.ok === true, r);
}
r = await call("POST", "/event", { body: { event: "league_create", deviceId: DEV_A, sessionId: JOURNEY_1, detail: "laksa" } });
check("event league_create emoji detail", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "league_join", deviceId: DEV_A, sessionId: JOURNEY_1, detail: "laksa" } });
check("event league_join emoji detail", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "emoji_change", deviceId: DEV_A, sessionId: JOURNEY_1, detail: "merlion" } });
check("event emoji_change detail", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "emoji_change", deviceId: DEV_A, sessionId: JOURNEY_1, detail: "not-real" } });
check("event invalid emoji detail dropped", r.status === 200, r);
r = await call("GET", "/admin/funnel?deviceId=" + DEV_B + "&days=1");
check("funnel forbidden other", r.status === 403, r);
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=7");
check("funnel counts journeys per play", r.status === 200 && r.data.events.home_view.journeys === 5 && r.data.events.play_start.journeys === 5 && r.data.events.first_click.journeys === 5 && r.data.events.second_click.journeys === 4 && r.data.events.finish.journeys === 3 && r.data.normalFunnel.home_view === 5 && r.data.normalFunnel.play_start === 1 && r.data.normalFunnel.first_click === 1 && r.data.normalFunnel.second_click === 1 && r.data.normalFunnel.finish === 1 && r.data.homeOutcomes.total === 5 && r.data.homeOutcomes.normal === 1 && r.data.homeOutcomes.flip === 1 && r.data.homeOutcomes.practice === 1 && r.data.homeOutcomes.tutorial === 1 && r.data.homeOutcomes.nothing === 1 && r.data.homeOutcomes.startedSomething === 4 && r.data.trend[6].home_view === 5 && r.data.trend[6].second_click === 1 && r.data.events.home_view.uniques === 1 && r.data.uniquePlayers === 1 && r.data.medianFinishSeconds === 60 && r.data.trend.length === 7 && r.data.trend[6].play_start === 1 && r.data.trend[6].finish === 1 && r.data.events.tutorial_start.journeys === 1 && r.data.events.flip_play.journeys === 1 && r.data.events.ranking_view.journeys === 1 && r.data.events.league_points_popup_dismissed.journeys === 1 && r.data.topEmojis.length === 2 && r.data.topEmojis[0].emoji === "laksa" && r.data.topEmojis[0].count === 2 && r.data.topEmojis[1].emoji === "merlion" && r.data.topEmojis[1].count === 1 && r.data.perGame.games === 2 && r.data.perGame.totalHints === 3 && r.data.perGame.hintJourneys === 1 && r.data.perGame.hintsPerGame === 1.5 && r.data.perGame.totalRestarts === 1 && r.data.perGame.restartJourneys === 1 && r.data.perGame.restartsPerGame === 0.5 && r.data.perGame.flipPlayFinishers === 1 && !("flipUnlockJourneys" in r.data.perGame), r);
// Flip play rate: a repeat Flip by the finisher (fresh journey) and a
// Flip by a device with no linked normal finish must not inflate the
// numerator beyond the one linked normal finisher.
r = await call("POST", "/event", { body: { event: "flip_play", deviceId: DEV_A, sessionId: JOURNEY_2, mode: "flip" } });
r = await call("POST", "/event", { body: { event: "flip_play", deviceId: DEV_B, sessionId: "99999999-9999-4999-8999-999999999999", mode: "flip" } });
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=7");
check("funnel flip play rate device-day subset", r.status === 200 && r.data.normalFunnel.finish === 1 && r.data.perGame.flipPlayFinishers === 1 && r.data.events.flip_play.journeys === 3, r);
// Home outcome priority: a tutorial-then-normal journey counts once
// as Normal (not Tutorial), so outcomes still sum to Home journeys.
const TUT_NORMAL = "12121212-1212-4121-8121-121212121212";
r = await call("POST", "/event", { body: { event: "home_view", deviceId: DEV_A, sessionId: TUT_NORMAL } });
r = await call("POST", "/event", { body: { event: "play_start", deviceId: DEV_A, sessionId: TUT_NORMAL, mode: "tutorial" } });
r = await call("POST", "/event", { body: { event: "play_start", deviceId: DEV_A, sessionId: TUT_NORMAL, mode: "normal" } });
check("event tutorial-then-normal journey", r.status === 200, r);
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=7");
check("funnel home outcomes counted once", r.status === 200 && r.data.homeOutcomes.total === 6 && r.data.homeOutcomes.normal === 2 && r.data.homeOutcomes.flip === 1 && r.data.homeOutcomes.practice === 1 && r.data.homeOutcomes.tutorial === 1 && r.data.homeOutcomes.nothing === 1 && r.data.homeOutcomes.startedSomething === 5 && r.data.homeOutcomes.normal + r.data.homeOutcomes.flip + r.data.homeOutcomes.practice + r.data.homeOutcomes.tutorial + r.data.homeOutcomes.nothing === r.data.homeOutcomes.total, r);
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=1&date=2020-01-01");
check("funnel empty range home outcomes", r.status === 200 && r.data.homeOutcomes.total === 0 && r.data.homeOutcomes.normal === 0 && r.data.homeOutcomes.flip === 0 && r.data.homeOutcomes.practice === 0 && r.data.homeOutcomes.tutorial === 0 && r.data.homeOutcomes.nothing === 0 && r.data.homeOutcomes.startedSomething === 0 && r.data.normalFunnel.play_start === 0 && r.data.normalFunnel.finish === 0, r);
// Daily practice replay emission: startRace must decide isPractice
// before tracking play_start, and track it via raceMode, so a replay
// after finishing is mode=practice rather than mode=normal.
const indexHtml = readFileSync(join(here, "..", "index.html"), "utf8");
const startRaceSegment = indexHtml.slice(indexHtml.indexOf("function startRace(race)"), indexHtml.indexOf("state.race = race;", indexHtml.indexOf("function startRace(race)")));
check("daily practice play_start mode", startRaceSegment.indexOf("state.isPractice = !!existingOfficial") !== -1 && startRaceSegment.indexOf("state.isPractice = !!existingOfficial") < startRaceSegment.indexOf('trackEvent("play_start", raceMode(race))'), startRaceSegment);
// New-player tutorial cohort: DEV_A first tracked Home today but
// already played/ranked earlier today, so DEV_A is a prior player,
// not new. DEV_B is new today and only starts; DEV_C first saw Home
// 8 days ago, so its tutorial finish today must not count as new.
r = await call("POST", "/event", { body: { event: "home_view", deviceId: DEV_B, sessionId: "33333333-3333-4333-8333-333333333333" } });
check("event home_view new DEV_B", r.status === 200, r);
r = await call("POST", "/event", { body: { event: "tutorial_start", deviceId: DEV_B, sessionId: "33333333-3333-4333-8333-333333333333", mode: "tutorial" } });
check("event tutorial_start new DEV_B", r.status === 200, r);
const eightDaysAgo = new Date(today + "T00:00:00Z");
eightDaysAgo.setUTCDate(eightDaysAgo.getUTCDate() - 8);
db.prepare("INSERT INTO events (device_id,session_id,date,event,mode,value,detail,ts) VALUES (?,?,?,?,?,?,?,?)")
  .run(DEV_C, "44444444-4444-4444-8444-444444444444", eightDaysAgo.toISOString().slice(0, 10), "home_view", "", null, null, Date.now() - 8 * 86400000);
r = await call("POST", "/event", { body: { event: "tutorial_finish", deviceId: DEV_C, sessionId: "44444444-4444-4444-8444-444444444444", mode: "tutorial" } });
check("event tutorial_finish returning DEV_C", r.status === 200, r);
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=7");
check("funnel new players through tutorial", r.status === 200 && r.data.newPlayerTutorial.firstTrackedHome === 2 && r.data.newPlayerTutorial.priorPlayers === 1 && r.data.newPlayerTutorial.newPlayers === 1 && r.data.newPlayerTutorial.tutorialStarted === 1 && r.data.newPlayerTutorial.tutorialFinished === 0 && r.data.newPlayerTutorial.startedPercent === 100 && r.data.newPlayerTutorial.finishedPercent === 0, r);
// Average plays by Singapore hour (all modes, labelled as such):
// yesterday has two normal play starts and one practice start around
// 09:30 SGT and one normal start at 21:15 SGT, so the 1-day
// averages are 3 and 1.
const yesterdayDate = new Date(today + "T00:00:00Z");
yesterdayDate.setUTCDate(yesterdayDate.getUTCDate() - 1);
const yesterdayKey = yesterdayDate.toISOString().slice(0, 10);
for (const [sessionId, utcTime] of [
  ["55555555-5555-4555-8555-555555555555", "01:30:00"],
  ["66666666-6666-4666-8666-666666666666", "01:45:00"],
  ["77777777-7777-4777-8777-777777777777", "13:15:00"],
]) {
  db.prepare("INSERT INTO events (device_id,session_id,date,event,mode,value,detail,ts) VALUES (?,?,?,?,?,?,?,?)")
    .run(DEV_A, sessionId, yesterdayKey, "play_start", "normal", null, null, Date.parse(yesterdayKey + "T" + utcTime + "Z"));
}
db.prepare("INSERT INTO events (device_id,session_id,date,event,mode,value,detail,ts) VALUES (?,?,?,?,?,?,?,?)")
  .run(DEV_A, "99999999-9999-4999-8999-999999999999", yesterdayKey, "play_start", "practice", null, null, Date.parse(yesterdayKey + "T01:50:00Z"));
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=1&offset=1");
check("funnel average plays by hour", r.status === 200 && r.data.hourlyPlays.length === 24 && r.data.hourlyPlays[9].plays === 3 && r.data.hourlyPlays[9].averagePlays === 3 && r.data.hourlyPlays[21].plays === 1 && r.data.hourlyPlays[21].averagePlays === 1 && r.data.hourlyPlays.reduce((sum,h)=>sum+h.plays,0) === 4, r);
// Primary cohort retention: two new devices first start the normal
// daily 7 days ago. DEV_E returns Home on D1/D3/D5/D7 and starts normal
// again on D1, D5 and D7 (not D3); DEV_F never returns. Three older
// players first tracked starting normal in the same cohort must be
// excluded from "new": prior counted play, prior ranking, prior league.
const DEV_E = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const DEV_F = "ffffffffffffffffffffffffffffffff";
const cohortDate = new Date(today + "T00:00:00Z");
cohortDate.setUTCDate(cohortDate.getUTCDate() - 7);
const cohortKey = cohortDate.toISOString().slice(0, 10);
const daysAgoKey = (n) => { const d = new Date(today + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10); };
const insertCohortEvent = (deviceId, dateKey, event, mode = "", time = "01:00:00") =>
  db.prepare("INSERT INTO events (device_id,session_id,date,event,mode,value,detail,ts) VALUES (?,?,?,?,?,?,?,?)")
    .run(deviceId, "88888888-8888-4888-8888-888888888888", dateKey, event, mode, null, null, Date.parse(dateKey + "T" + time + "Z"));
for (const deviceId of [DEV_E, DEV_F]) insertCohortEvent(deviceId, cohortKey, "play_start", "normal");
for (const dateKey of [daysAgoKey(6), daysAgoKey(4), daysAgoKey(2), today]) insertCohortEvent(DEV_E, dateKey, "home_view");
for (const dateKey of [daysAgoKey(6), daysAgoKey(2), today]) insertCohortEvent(DEV_E, dateKey, "play_start", "normal", "01:05:00");
const DEV_G = "11111111111111111111111111111111";
const DEV_H = "22222222222222222222222222222222";
const DEV_I = "33333333333333333333333333333333";
db.prepare("INSERT INTO daily_players (date,player_id) VALUES (?,?)").run(daysAgoKey(8), DEV_G);
db.prepare("INSERT INTO rankings (date,mode,player_id,clicks,hints,time_seconds,submitted_at) VALUES (?, 'normal', ?, 4, 0, 60, ?)")
  .run(daysAgoKey(8), DEV_H, Date.parse(daysAgoKey(8) + "T01:00:00Z"));
db.prepare("INSERT INTO leagues (id,kind,name,invite_code,creator_id,duration_days,starts_on,ends_on,created_at) VALUES ('cohort-prior-league','friends','Prior League',NULL,?,7,?,?,?)")
  .run(DEV_I, daysAgoKey(8), daysAgoKey(2), Date.parse(daysAgoKey(8) + "T01:00:00Z"));
db.prepare("INSERT INTO league_members (league_id,player_id,nickname,nickname_key,emoji,joined_on,joined_at) VALUES ('cohort-prior-league',?,'Prior','prior',NULL,?,?)")
  .run(DEV_I, daysAgoKey(8), Date.parse(daysAgoKey(8) + "T01:00:00Z"));
for (const deviceId of [DEV_G, DEV_H, DEV_I]) {
  insertCohortEvent(deviceId, cohortKey, "play_start", "normal", "02:00:00");
  insertCohortEvent(deviceId, daysAgoKey(6), "home_view", "", "02:00:00");
  insertCohortEvent(deviceId, daysAgoKey(6), "play_start", "normal", "02:05:00");
}
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=7");
const cohort7 = r.data.retentionCohorts.find(c => c.date === cohortKey);
const cohortPartial = r.data.retentionCohorts[r.data.retentionCohorts.length - 1];
check("funnel cohort retention first normal start D1/D3/D5/D7", r.status === 200 && r.data.retentionCohorts.length > 0 && r.data.retentionCohorts.every(c => c.firstNormalStarts > 0) && cohort7.firstNormalStarts === 5 && cohort7.priorPlayers === 3 && cohort7.newPlayers === 2 && cohort7.d1StartedNormal === 1 && cohort7.d1ReturnedHome === 1 && cohort7.d1Percent === 50 && cohort7.d1HomePercent === 50 && cohort7.d3StartedNormal === 0 && cohort7.d3ReturnedHome === 1 && cohort7.d3Percent === 0 && cohort7.d3HomePercent === 50 && cohort7.d5StartedNormal === 1 && cohort7.d5ReturnedHome === 1 && cohort7.d5Percent === 50 && cohort7.d5HomePercent === 50 && cohort7.d5Due === true && cohort7.d5Provisional === false && cohort7.d7StartedNormal === 1 && cohort7.d7ReturnedHome === 1 && cohort7.d7Percent === 50 && cohort7.d7Provisional === true && cohortPartial.date === "2026-12-10" && cohortPartial.partialReset === true && cohortPartial.firstNormalStarts === 1 && cohortPartial.newPlayers === 1 && cohortPartial.d1Due === true && cohortPartial.d1Provisional === true && cohortPartial.d1Percent === null && cohortPartial.d3Due === false && cohortPartial.d3Percent === null && cohortPartial.d7Due === false && cohortPartial.d7Percent === null, r);

// Started-nothing breakdown on an isolated historical day: each
// journey classified once by priority, with already-finished
// inferred from a same-day ranking submitted before Home.
const idleDevices = ["11111111111111111111111111111111","22222222222222222222222222222222","33333333333333333333333333333333","44444444444444444444444444444444","55555555555555555555555555555555","66666666666666666666666666666666","77777777777777777777777777777777","88888888888888888888888888888888"];
const idleBaseTs = Date.parse(yesterdayKey + "T02:00:00Z");
const insertEvent = (deviceId, sessionId, dateKey, event, mode = "", value = null, detail = null, ts = idleBaseTs) =>
  db.prepare("INSERT INTO events (device_id,session_id,date,event,mode,value,detail,ts) VALUES (?,?,?,?,?,?,?,?)")
    .run(deviceId, sessionId, dateKey, event, mode, value, detail, ts);
idleDevices.forEach((deviceId, i) => {
  if (i !== 3) insertEvent(deviceId, "idle-first-" + i, daysAgoKey(3), "home_view", "", null, null, idleBaseTs - 3 * 86400000);
  insertEvent(deviceId, "idle-journey-" + i, yesterdayKey, "home_view");
});
db.prepare("INSERT INTO rankings (date,mode,player_id,clicks,hints,time_seconds,submitted_at) VALUES (?, 'normal', ?, 4, 0, 60, ?)")
  .run(yesterdayKey, idleDevices[0], idleBaseTs - 1000);
insertEvent(idleDevices[1], "idle-journey-1", yesterdayKey, "league_board_view");
insertEvent(idleDevices[2], "idle-journey-2", yesterdayKey, "sg_home_popup_dismissed");
insertEvent(idleDevices[2], "idle-journey-2", yesterdayKey, "home_exit", "", 2, "hidden");
insertEvent(idleDevices[3], "idle-journey-3", yesterdayKey, "home_exit", "", 3, "hidden");
insertEvent(idleDevices[4], "idle-journey-4", yesterdayKey, "home_exit", "", 5, "hidden");
insertEvent(idleDevices[5], "idle-journey-5", yesterdayKey, "home_exit", "", 20, "graph");
insertEvent(idleDevices[7], "idle-journey-7", yesterdayKey, "ranking_view", "normal");
r = await call("GET", "/admin/funnel?deviceId=" + DEV_A + "&days=1&date=" + yesterdayKey);
check("funnel started-nothing breakdown", r.status === 200 && r.data.startedNothing.total === 8 && r.data.startedNothing.alreadyFinished === 1 && r.data.startedNothing.checkedRankingsLeague === 2 && r.data.startedNothing.dismissedPopup === 1 && r.data.startedNothing.newPlayer === 1 && r.data.startedNothing.returningQuickExit === 1 && r.data.startedNothing.returningStayed === 1 && r.data.startedNothing.noExitRecorded === 1 && r.data.startedNothing.newPlayers === 1 && r.data.startedNothing.returningPlayers === 7 && r.data.startedNothing.exitRecorded === 4 && r.data.startedNothing.quickExits === 3 && r.data.startedNothing.medianHomeSeconds === 4, r);
for (const [event, detail, value] of [["sg_home_popup_dismissed", null, null], ["league_board_view", null, null], ["home_exit", "play", 4.5], ["home_view", "finished_today", null]]) {
  r = await call("POST", "/event", { body: { event, deviceId: DEV_A, sessionId: "idle-new-events", detail, value } });
  check("event " + event, r.status === 200 && r.data.ok === true, r);
}
const storedDetails = db.prepare("SELECT event, detail, value FROM events WHERE session_id='idle-new-events' ORDER BY id").all();
check("event new detail validation", storedDetails.length === 4 && storedDetails[2].detail === "play" && storedDetails[2].value === 4.5 && storedDetails[3].detail === "finished_today", storedDetails);

// Rate limit: 10 plays/min/visitor in-memory. Fresh IP so earlier
// plays do not count; the 11th within the minute is a 429.
let lastStatus = 0;
for (let i = 0; i < 11; i++) {
  r = await call("POST", "/play", { body: {}, headers: { "CF-Connecting-IP": "198.51.100.7" } });
  lastStatus = r.status;
}
check("play rate limit 429 on 11th", lastStatus === 429, r);

// Unknown route + preflight.
r = await call("GET", "/nope");
check("404 shape", r.status === 404, r);
const preflight = await worker.fetch(
  new Request("https://worker.test/play", { method: "OPTIONS" }), env, {}
);
check("OPTIONS 204", preflight.status === 204, preflight.status);


// --- Leagues ---
const DEV_D = "dddddddddddddddddddddddddddddddd";
const addDaysT = (d,n)=>new Date(Date.parse(d+"T00:00:00Z")+n*86400000).toISOString().slice(0,10);
const yesterday = addDaysT(today,-1);
r = await call("POST", "/league/create", { body: { deviceId: DEV_A, name: "Kopitiam Crew", nickname: "Andrew", durationDays: 9 } });
check("league bad duration 400", r.status === 400, r);
r = await call("POST", "/league/create", { body: { deviceId: DEV_A, name: "Kopitiam Crew", nickname: "Andrew", emoji: "laksa", durationDays: 7 } });
check("league create starts tomorrow", r.status === 200 && r.data.league.startsOn === addDaysT(today,1) && r.data.inviteCode.length === 16, r);
const leagueId = r.data.league.id, inviteCode = r.data.inviteCode;
r = await call("GET", "/league/invite?code=" + inviteCode);
check("league invite preview", r.data.league.name === "Kopitiam Crew" && r.data.league.memberCount === 1 && r.data.joined === false, r);
r = await call("GET", "/league/invite?code=" + inviteCode + "&deviceId=" + DEV_A);
check("league invite already member", r.data.joined === true, r);
r = await call("GET", "/league/invite?code=" + inviteCode + "&deviceId=" + DEV_D);
check("league invite non-member", r.data.joined === false, r);
r = await call("POST", "/league/join", { body: { deviceId: DEV_B, code: inviteCode, nickname: "andrew" } });
check("league nickname taken 409", r.status === 409, r);
r = await call("POST", "/league/join", { body: { deviceId: DEV_B, code: inviteCode, nickname: "Bee", emoji: "not-real" } });
check("league invalid emoji 400", r.status === 400, r);
r = await call("POST", "/league/join", { body: { deviceId: DEV_B, code: inviteCode, nickname: "Bee", emoji: "merlion" } });
check("league join B", r.status === 200 && r.data.league.memberCount === 2, r);
r = await call("POST", "/league/join", { body: { deviceId: DEV_C, code: inviteCode, nickname: "Cee" } });
check("league join C", r.status === 200, r);
r = await call("GET", "/league/board?id=" + leagueId + "&deviceId=" + DEV_D);
check("league board non-member 403", r.status === 403, r);
// Backdate league + A/B membership; C is a late joiner (joined today).
db.prepare("UPDATE leagues SET starts_on=?, ends_on=? WHERE id=?").run(addDaysT(today,-2), addDaysT(today,4), leagueId);
db.prepare("UPDATE league_members SET joined_on=? WHERE league_id=? AND player_id IN (?,?)").run(addDaysT(today,-2), leagueId, DEV_A, DEV_B);
db.prepare("INSERT INTO rankings VALUES (?,?,?,?,?,?,?)").run(yesterday,"normal",DEV_A,3,0,40,1000);
db.prepare("INSERT INTO rankings VALUES (?,?,?,?,?,?,?)").run(yesterday,"normal",DEV_B,4,0,40,2000);
r = await call("GET", "/league/board?id=" + leagueId + "&deviceId=" + DEV_A);
// Yesterday: A 2pts, B 1pt. Today normal: C 2pts, A 1pt (Flip ignored).
// Overall excludes today entirely: frozen through yesterday.
check("league overall excludes today", r.data.overall.map(x=>x.nickname+":"+x.points).join(",") === "Andrew:2,Bee:1,Cee:0", r.data.overall);
check("league overall through yesterday", r.data.overallThrough === yesterday && r.data.yesterdayPointsDate === yesterday, r.data);
check("league yesterday points split", r.data.overall.map(x=>x.nickname+":"+x.pointsBeforeYesterday+"+"+x.yesterdayPoints+"@"+x.rankBeforeYesterday).join(",") === "Andrew:0+2@1,Bee:0+1@2,Cee:0+0@3", r.data.overall);
check("league summary frozen myPoints", r.data.league.myRank === 1 && r.data.league.myPoints === 2, r.data.league);
// Wins are frozen days only: Andrew won yesterday (1); Cee leads today
// provisionally, so no win yet.
check("league wins exclude today provisional", r.data.overall.map(x=>x.nickname+":"+x.wins).join(",") === "Andrew:1,Bee:0,Cee:0", r.data.overall);
// Podiums are frozen top-3 finishes: Andrew 1st and Bee 2nd yesterday;
// Cee's provisional today result does not count yet.
check("league podiums exclude today provisional", r.data.overall.map(x=>x.nickname+":"+x.podiums).join(",") === "Andrew:1,Bee:1,Cee:0", r.data.overall);
check("league today provisional", r.data.today.provisional === true && r.data.today.entries.length === 2 && r.data.today.notPlayed[0].nickname === "Bee" && r.data.today.notPlayed[0].emoji === "merlion", r.data.today);
check("league board emoji", r.data.overall[0].emoji === "laksa" && r.data.league.myEmoji === "laksa", r.data.overall);
r = await call("POST", "/league/emoji", { body: { deviceId: DEV_A, id: leagueId, emoji: "not-real" } });
check("change emoji invalid 400", r.status === 400, r);
r = await call("POST", "/league/emoji", { body: { deviceId: DEV_D, id: leagueId, emoji: "kopi-cup" } });
check("change emoji non-member 403", r.status === 403, r);
r = await call("POST", "/league/emoji", { body: { deviceId: DEV_A, id: leagueId, emoji: "teh-c-siew-dai" } });
check("change emoji ok per-league", r.status === 200 && r.data.emoji === "teh-c-siew-dai" && r.data.league.myEmoji === "teh-c-siew-dai" && r.data.league.myNickname === "Andrew", r);
r = await call("GET", "/league/board?id=" + leagueId + "&deviceId=" + DEV_A);
check("change emoji on board", r.data.overall[0].emoji === "teh-c-siew-dai", r.data.overall);
check("league movement", r.data.overall[0].movement === 0 && r.data.overall[1].movement === 0 && r.data.overall[2].movement === "new", r.data.overall);
// First frozen day: league started yesterday and A/B joined that day,
// so they are no longer NEW — flat movement. C joined today: still NEW.
r = await call("POST", "/league/create", { body: { deviceId: DEV_A, name: "First Day", nickname: "Andrew", emoji: "laksa", durationDays: 7 } });
const firstDayId = r.data.league.id, firstDayCode = r.data.inviteCode;
await call("POST", "/league/join", { body: { deviceId: DEV_B, code: firstDayCode, nickname: "Bee", emoji: "merlion" } });
await call("POST", "/league/join", { body: { deviceId: DEV_C, code: firstDayCode, nickname: "Cee" } });
db.prepare("UPDATE leagues SET starts_on=?, ends_on=? WHERE id=?").run(yesterday, addDaysT(today,20), firstDayId);
db.prepare("UPDATE league_members SET joined_on=? WHERE league_id=? AND player_id IN (?,?)").run(yesterday, firstDayId, DEV_A, DEV_B);
r = await call("GET", "/league/board?id=" + firstDayId + "&deviceId=" + DEV_A);
check("first frozen day movement flat not new", r.data.overall.map(x=>x.nickname+":"+x.movement).join(",") === "Andrew:0,Bee:0,Cee:new", r.data.overall);
// Late joiner who joined yesterday mid-league: also flat, not NEW,
// once yesterday has frozen; only today's joiner is NEW.
r = await call("POST", "/league/create", { body: { deviceId: DEV_A, name: "Late Joiner", nickname: "Andrew", emoji: "laksa", durationDays: 7 } });
const lateId = r.data.league.id, lateCode = r.data.inviteCode;
await call("POST", "/league/join", { body: { deviceId: DEV_B, code: lateCode, nickname: "Bee", emoji: "merlion" } });
await call("POST", "/league/join", { body: { deviceId: DEV_C, code: lateCode, nickname: "Cee" } });
db.prepare("UPDATE leagues SET starts_on=?, ends_on=? WHERE id=?").run(addDaysT(today,-3), addDaysT(today,21), lateId);
db.prepare("UPDATE league_members SET joined_on=? WHERE league_id=? AND player_id=?").run(addDaysT(today,-3), lateId, DEV_A);
db.prepare("UPDATE league_members SET joined_on=? WHERE league_id=? AND player_id=?").run(yesterday, lateId, DEV_B);
r = await call("GET", "/league/board?id=" + lateId + "&deviceId=" + DEV_A);
check("joined yesterday movement flat not new", r.data.overall.find(x=>x.nickname==="Bee").movement === 0 &&
  r.data.overall.find(x=>x.nickname==="Cee").movement === "new", r.data.overall);
const snap = db.prepare("SELECT COUNT(*) c FROM league_daily_points WHERE league_id=? AND date=?").get(leagueId,yesterday);
check("league past day frozen snapshot", snap.c === 2, snap);
env.LEAGUE_EXPERIMENTAL = "1";
r = await call("POST", "/league/create", { body: { deviceId: DEV_D, name: "Nope", nickname: "Dee", durationDays: 7 } });
check("league experimental gate", r.status === 403, r);
delete env.LEAGUE_EXPERIMENTAL;
// Singapore League
r = await call("GET", "/league/singapore?deviceId=" + DEV_D);
check("singapore season 30d", r.data.league.durationDays === 30 && r.data.joined === false, r);
check("home join prompt eligible for any non-member", r.data.homeJoinPromptEligible === true, r);
db.prepare("INSERT INTO sg_home_join_prompt_allowlist (player_id,source_date,created_at) VALUES (?,?,?)").run(DEV_D, "2026-12-09", Date.now());
r = await call("GET", "/league/singapore?deviceId=" + DEV_D);
check("home join prompt eligible regardless of old allowlist", r.data.homeJoinPromptEligible === true && r.data.joined === false, r);
r = await call("GET", "/league/singapore?deviceId=" + DEV_A);
check("home join prompt eligible for non-allowlisted non-member", r.data.homeJoinPromptEligible === true, r);
const sgId = r.data.league.id;
r = await call("POST", "/league/singapore/join", { body: { deviceId: DEV_D, nickname: "Dee", emoji: "durian" } });
check("singapore join", r.status === 200 && r.data.league.name === "Singapore League", r);
r = await call("GET", "/league/singapore?deviceId=" + DEV_D);
check("home join prompt stops after joining", r.data.joined === true && r.data.homeJoinPromptEligible === false, r);
r = await call("POST", "/league/singapore/join", { body: { deviceId: DEV_A, nickname: "dee" } });
check("singapore nickname taken", r.status === 409, r);
// Mine / home max 2 total (pinned SG join card + 1 friends)
await call("POST", "/league/create", { body: { deviceId: DEV_A, name: "Second", nickname: "Andrew", durationDays: 14 } });
await call("POST", "/league/create", { body: { deviceId: DEV_A, name: "Third", nickname: "Andrew", durationDays: 30 } });
r = await call("GET", "/league/mine?deviceId=" + DEV_A);
check("league mine home max2 total ending soonest", r.data.homeLeagues.length === 1 && r.data.homeLeagues[0].name === "Kopitiam Crew", r.data.homeLeagues);
// Finished + creator-only rematch
db.prepare("UPDATE leagues SET starts_on=?, ends_on=? WHERE id=?").run(addDaysT(today,-8), yesterday, leagueId);
r = await call("GET", "/league/board?id=" + leagueId + "&deviceId=" + DEV_A);
check("league finished winner", r.data.league.status === "finished" && r.data.league.winner.nickname === "Andrew" && r.data.league.winner.emoji === "teh-c-siew-dai", r.data.league);
r = await call("POST", "/league/emoji", { body: { deviceId: DEV_A, id: leagueId, emoji: "laksa" } });
check("change emoji finished frozen 400", r.status === 400, r);
r = await call("POST", "/league/rematch", { body: { deviceId: DEV_B, id: leagueId } });
check("rematch non-creator 403", r.status === 403, r);
r = await call("POST", "/league/rematch", { body: { deviceId: DEV_A, id: leagueId } });
check("rematch starts tomorrow same members", r.status === 200 && r.data.league.startsOn === addDaysT(today,1) && r.data.league.memberCount === 3 && r.data.league.myPoints === 0, r);
r = await call("POST", "/league/rematch", { body: { deviceId: DEV_A, id: leagueId } });
check("rematch duplicate guarded", r.data.alreadyRematched === true, r);
// Leave league: non-member blocked, Singapore allowed, creator
// leaving a friends league leaves the league standing for others.
r = await call("POST", "/league/leave", { body: { deviceId: DEV_D, id: leagueId } });
check("leave non-member 403", r.status === 403, r);
r = await call("POST", "/league/leave", { body: { deviceId: DEV_D, id: sgId } });
check("leave singapore league", r.status === 200 && r.data.ok === true, r);
r = await call("GET", "/league/singapore?deviceId=" + DEV_D);
check("singapore rejoined flag false after leave", r.data.joined === false && r.data.league.memberCount === 0, r);
r = await call("POST", "/league/leave", { body: { deviceId: DEV_A, id: leagueId } });
check("creator leave friends league", r.status === 200 && r.data.ok === true, r);
r = await call("GET", "/league/board?id=" + leagueId + "&deviceId=" + DEV_B);
check("league remains after creator leaves", r.status === 200 && r.data.league.memberCount === 2, r);
r = await call("GET", "/league/board?id=" + leagueId + "&deviceId=" + DEV_A);
check("board blocked after leaving", r.status === 403, r);
r = await call("GET", "/league/mine?deviceId=" + DEV_A);
check("mine excludes left league", !r.data.leagues.some(l => l.id === leagueId), r.data.leagues.map(l => l.name));
// Singapore League pinned on Home even with 3+ leagues: max 2
// total, SG first plus 1 friends league (DEV_A in Second/Third/rematch).
r = await call("POST", "/league/singapore/join", { body: { deviceId: DEV_A, nickname: "AndrewSG", emoji: "kaya-toast" } });
check("singapore join for home pin test", r.status === 200, r);
r = await call("GET", "/league/mine?deviceId=" + DEV_A);
check("home leagues pin singapore plus 1 friend max2 total", r.data.homeLeagues.length === 2 && r.data.homeLeagues[0].kind === "singapore" && r.data.homeLeagues[1].kind !== "singapore", r.data.homeLeagues.map(l => l.name));

console.log("\nAll " + passed + " checks passed.");
