// ============================================================================
// CanLinkMeh counter + leagues — Cloudflare Worker + D1 (league preparation, NOT deployed)
// -----------------------------------------------------------------------------
// Drop-in replacement for worker.js (the KV version). Same endpoint URLs,
// same response shapes, same validation, same admin-key checks. The only
// storage change is env.COUNTERS (KV) -> env.DB (D1). Do NOT deploy this
// until the D1 database exists, schema.sql has run, and the KV backfill
// has been imported and verified — see d1-migration/README.md.
//
// Endpoints (identical to worker.js):
//   POST /play, GET /stats, GET /, GET /history,
//   POST /feedback, GET /feedback, DELETE /feedback (admin),
//   POST /rank, GET /rank (single-day and multi-day ?dates=),
//   GET /rank/mine (history sync, grant-table scoped only),
//   GET /admin/rank-device (admin), DELETE /admin/rank (admin),
//   GET /experiments, POST /admin/experiments-whitelist (admin),
//   POST /event, GET /admin/check, GET /admin/funnel (Andrew whitelist).
// Flip mode (?mode=flip / body mode) uses rankings.mode = 'flip';
// normal and flip boards are fully separate, exactly as the KV prefixes
// were. Rank order: clicks + hints (lowest wins), then fewest clicks,
// then fastest time, then earliest submission. One entry per device ID
// per date per mode; a duplicate submission returns the existing rank
// and never overwrites. Boards start 2026-12-04; submissions only for
// the current Singapore date.
//
// RATE LIMITING WITHOUT KV WRITES
//   The KV version wrote a rate-limit key on every play / rank / feedback
//   (that is what burned the 1,000 writes/day free limit). This version
//   keeps the same limits (10 plays/min/visitor, 5 rank submits/hr/IP,
//   3 feedback/hr/IP) in an in-memory Map inside the Worker isolate.
//   Trade-off, stated plainly: in-memory limits are per-isolate and
//   reset whenever Cloudflare recycles the isolate, so they are a
//   best-effort brake on bursts from one source, not a hard global cap.
//   That is acceptable here — the limits only ever guarded against
//   casual flooding, and duplicate rank submissions are still rejected
//   by the rankings primary key. If a hard cap is ever needed, add
//   Cloudflare's Rate Limiting binding or a WAF rate-limit rule in
//   front of this Worker; do not reintroduce per-request KV writes.
//
// COUNTER SEMANTICS (preserved from KV, including its quirks)
//   - totals.total_unique and daily_stats.unique_players are STORED
//     counters, incremented only for a never-seen / new-today identity.
//     They are not derived from row counts, because the KV totals carry
//     a pre-device-ID baseline that row counts cannot reproduce.
//   - Identity mirrors the KV keys exactly: with a deviceId, the daily
//     and ever identities are both the deviceId; without one (old game
//     versions), the daily identity is sha256(ip + "|" + date) and the
//     ever identity is sha256(ip), matching the old u:/seen: keys, so a
//     backfilled daily_players/players row dedupes correctly after
//     cutover. Raw IPs are never stored.
//   - POST /play is one D1 batch (one transaction): the unique
//     increments are computed with EXISTS checks against the dedupe
//     tables before the dedupe rows are inserted, so concurrent plays
//     cannot lose counts the way KV read-modify-write could.
//
// DEPLOY (summary — full steps in d1-migration/README.md)
//   1. Create D1 database `canlinkmeh` (location hint APAC).
//   2. Run d1-migration/schema.sql against it.
//   3. Backfill from KV (d1-migration/export-kv-to-sql.mjs) and verify.
//   4. On the existing canlinkmeh-counter Worker, add a D1 binding:
//      variable name DB -> database canlinkmeh. Keep the COUNTERS KV
//      binding and the FEEDBACK_ADMIN_KEY secret in place.
//   5. Paste this file over the Worker code and Deploy.
//   Rollback is pasting worker.js back; KV is untouched by this code,
//   but plays/ranks recorded in D1 after cutover will not be in KV.
// ============================================================================

const ALLOWED_ORIGINS = [
  "https://canlinkmeh.fyi",
  "https://www.canlinkmeh.fyi",
  "https://andrewlimcj.github.io",
  // Local testing only — remove if you never test locally:
  "http://localhost:8000",
  "http://127.0.0.1:8000",
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "https://canlinkmeh.fyi",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
  "Access-Control-Max-Age": "86400",
};

// --- Feedback validation (mirrors the game-side checks) ------------------
// Small profanity list, whole-word matching with light leetspeak folding.
// This is a first line of defence, not a perfect filter — the maker can
// delete anything improper that slips through via DELETE /feedback.
const PROFANITY = [
  "fuck", "fucking", "fucker", "shit", "bullshit", "bitch", "bastard",
  "damn", "crap", "asshole", "dick", "pussy", "cunt", "whore", "slut",
  "wank", "prick", "bollocks", "bloody hell",
];
function foldLeet(text) {
  return text
    .toLowerCase()
    .replace(/0/g, "o").replace(/1/g, "i").replace(/3/g, "e")
    .replace(/4/g, "a").replace(/5/g, "s").replace(/7/g, "t")
    .replace(/@/g, "a").replace(/\$/g, "s").replace(/!/g, "i");
}
function containsProfanity(text) {
  const folded = foldLeet(text);
  const spaced = folded.replace(/[^a-z]+/g, " ");
  return PROFANITY.some((w) => spaced.includes(" " + w + " ") || spaced.startsWith(w + " ") || spaced.endsWith(" " + w) || spaced === w);
}
function feedbackProblem(rating, message, name) {
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return "Rating must be 1–5 stars";
  if (typeof message !== "string") return "Message is required";
  const msg = message.trim();
  if (msg.length < 3) return "Message is too short — tell us a little more";
  if (msg.length > 500) return "Message is too long — keep it under 500 characters";
  if (containsProfanity(msg)) return "Let's keep it friendly — please reword that";
  const links = (msg.match(/https?:\/\/|www\.|\.com|\.sg|\.net|\.org/g) || []).length;
  if (links >= 2 || (links >= 1 && msg.replace(/https?:\/\/\S+|www\.\S+/g, "").trim().length < 10)) {
    return "That looks like a link, not feedback — tell us what you think of the game";
  }
  // Keyboard-mash gibberish: one character repeated, or almost no vowels.
  if (/(.)\1{5,}/.test(msg)) return "That doesn't look like feedback — tell us what you think";
  const letters = msg.replace(/[^a-zA-Z]/g, "");
  if (letters.length >= 12 && !/[aeiouAEIOU]/.test(letters)) return "That doesn't look like feedback — tell us what you think";
  if (name !== undefined && name !== null && typeof name === "string" && name.trim().length > 50) {
    return "Name is too long — keep it under 50 characters";
  }
  return null;
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

// Date in Asia/Singapore, e.g. "2026-12-01". Days roll over at 00:00 SGT,
// so "today" matches the game's Singapore puzzle day (not UTC).
function todayStr() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// SHA-256 hex of a string, using the Workers WebCrypto API.
async function sha256Hex(text) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function num(value) {
  const n = parseInt(value || "0", 10);
  return Number.isFinite(n) ? n : 0;
}

// --- In-memory rate limiting (no KV/D1 writes) ---------------------------
// Fixed windows aligned to the epoch, same limits and window sizes as
// the KV version. Per-isolate and reset on recycle — see the header.
const rateBuckets = new Map(); // key -> { windowStart, count }

function rateBucket(key, windowMs) {
  const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
  let bucket = rateBuckets.get(key);
  if (!bucket || bucket.windowStart !== windowStart) {
    bucket = { windowStart, count: 0 };
    rateBuckets.set(key, bucket);
  }
  return bucket;
}
function rateLimitExceeded(key, limit, windowMs) {
  return rateBucket(key, windowMs).count >= limit;
}
function rateLimitRecord(key, windowMs) {
  rateBucket(key, windowMs).count += 1;
  // Opportunistic cleanup so a long-lived isolate does not grow the
  // map without bound: drop buckets from earlier windows.
  if (rateBuckets.size > 10000) {
    const now = Date.now();
    for (const [k, b] of rateBuckets) {
      if (now - b.windowStart > 3600000) rateBuckets.delete(k);
    }
  }
}

// --- Anonymous daily rankings ------------------------------------------
// One row per device ID per date per mode in the rankings table.
// No names, no IPs: the IP is only SHA-256 hashed for the in-memory
// rate limit (as with feedback) and never stored with the score.
// Boards are per-day and freeze at end of day (SGT) — submissions are
// accepted only for the current Singapore date. Rankings launch at
// midnight at the start of 4 Dec 2026 SGT; 30 Nov–3 Dec have no boards.
const RANK_LAUNCH_DATE = "2026-12-04";
const RANK_MAX_CLICKS = 20;
const RANK_MAX_TIME_SECONDS = 86400; // 24h — anything longer is nonsense
// The timer starts at the first click and only counts active
// article time, so a known-route replay can legitimately average
// under 2s/click (Daniel, 20 Dec 2026: 4 clicks in 7s after
// restarts was rejected, then erased locally). 1s/click still
// stops scripted instant submissions; the minimum-clicks guard
// above remains the main anti-cheat.
const RANK_MIN_TIME_1_CLICK_SECONDS = 1;
const RANK_MIN_SECONDS_PER_CLICK = 1;
const RANK_MAX_SUBMITS_PER_IP_PER_HOUR = 5;
// Minimum possible clicks per banked puzzle, normal and Flip, from the
// verified shortest routes. Submissions below the minimum are rejected
// (the error never states the number — the ideal count stays hidden).
// Dates not listed here have no minimum-clicks guard, so ADD each new
// puzzle's normal + Flip minima here when it is banked.
const RANK_MIN_CLICKS = {
  "2026-11-30": { normal: 4, flip: 3 },
  "2026-12-01": { normal: 3, flip: 3 },
  "2026-12-02": { normal: 3, flip: 3 },
  "2026-12-03": { normal: 4, flip: 3 },
  "2026-12-04": { normal: 3, flip: 4 },
  "2026-12-05": { normal: 4, flip: 2 },
  "2026-12-06": { normal: 4, flip: 3 },
  "2026-12-07": { normal: 4, flip: 4 },
  "2026-12-08": { normal: 5, flip: 5 },
  "2026-12-09": { normal: 3, flip: 3 },
  "2026-12-10": { normal: 4, flip: 4 },
  "2026-12-11": { normal: 4, flip: 3 },
  "2026-12-12": { normal: 4, flip: 4 },
  "2026-12-13": { normal: 4, flip: 4 },
  "2026-12-14": { normal: 3, flip: 3 },
  "2026-12-15": { normal: 4, flip: 4 },
  "2026-12-16": { normal: 5, flip: 4 },
  "2026-12-17": { normal: 4, flip: 4 },
  "2026-12-18": { normal: 4, flip: 4 },
  "2026-12-19": { normal: 4, flip: 3 },
  "2026-12-20": { normal: 4, flip: 4 },
  "2026-12-21": { normal: 4, flip: 3 },
  "2026-12-22": { normal: 4, flip: 3 },
  "2026-12-23": { normal: 4, flip: 3 },
  "2026-12-24": { normal: 4, flip: 3 },
  "2026-12-25": { normal: 4, flip: 3 },
  "2026-12-26": { normal: 4, flip: 3 },
  "2026-12-27": { normal: 5, flip: 5 },
  "2026-12-28": { normal: 4, flip: 3 },
  "2026-12-29": { normal: 3, flip: 3 },
  "2026-12-30": { normal: 4, flip: 3 },
  "2026-12-31": { normal: 5, flip: 3 },
  "2027-01-01": { normal: 4, flip: 3 },
  "2027-01-02": { normal: 3, flip: 3 },
  "2027-01-03": { normal: 4, flip: 3 },
  "2027-01-04": { normal: 5, flip: 3 },
  "2027-01-05": { normal: 3, flip: 3 },
  "2027-01-06": { normal: 4, flip: 3 },
  "2027-01-07": { normal: 5, flip: 3 },
  "2027-01-08": { normal: 4, flip: 3 },
  "2027-01-09": { normal: 3, flip: 3 },
  "2027-01-10": { normal: 4, flip: 3 },
  "2027-01-11": { normal: 5, flip: 4 },
};

// Ranking mode: absent / empty / "normal" is the normal board, "flip"
// is the separate flip board. Anything else returns null so callers
// reject it with a 400 rather than silently using the normal board.
function parseRankMode(raw) {
  if (raw === undefined || raw === null || raw === "" || raw === "normal") {
    return "normal";
  }
  if (raw === "flip") return "flip";
  return null;
}

// True only for a real calendar date in YYYY-MM-DD form.
function isRealDateStr(s) {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// Device IDs are the game's fixed per-device IDs from localStorage
// (opaque strings, e.g. UUIDs). Accept any non-empty token-like ID;
// reject anything missing, blank, absurdly long, or containing
// characters that could smuggle path trickery.
function isValidDeviceId(id) {
  return (
    typeof id === "string" &&
    id.trim().length >= 6 &&
    id.trim().length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9\-_.]*$/.test(id.trim())
  );
}

// Validate a POST /rank body. Returns an error string, or null if OK.
// `mode` is the effective mode (body or query, already resolved by the
// caller) so the minimum-clicks guard uses the right board. Trust-based
// beyond this: there is no route proof, so a plausible score at or
// above the minimum is accepted at face value.
function rankProblem(body, mode, allowPastDate) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "A JSON object {date, deviceId, clicks, hints, timeSeconds} is required";
  }
  if (parseRankMode(body.mode) === null) {
    return "Mode must be 'normal' or 'flip'";
  }
  if (!isRealDateStr(body.date)) {
    return "Date must be a real date in YYYY-MM-DD form";
  }
  if (body.date < RANK_LAUNCH_DATE) {
    return "Rankings start 4 Dec 2026 — there is no board before then";
  }
  const today = todayStr();
  if (body.date > today) {
    return "Date is in the future";
  }
  if (body.date !== today && !allowPastDate) {
    return "That day's board is closed — rankings only accept today's date";
  }
  if (!isValidDeviceId(body.deviceId)) {
    return "A valid deviceId is required";
  }
  if (!Number.isInteger(body.clicks) || body.clicks < 1 || body.clicks > RANK_MAX_CLICKS) {
    return "Clicks must be a whole number from 1 to 20";
  }
  if (!Number.isInteger(body.hints) || body.hints < 0 || body.hints > RANK_MAX_CLICKS) {
    return "Hints must be a whole number from 0 to 20";
  }
  if (
    typeof body.timeSeconds !== "number" ||
    !Number.isFinite(body.timeSeconds) ||
    body.timeSeconds < 0 ||
    body.timeSeconds > RANK_MAX_TIME_SECONDS
  ) {
    return "TimeSeconds must be a number of seconds from 0 to 86400";
  }
  const minClicks = (RANK_MIN_CLICKS[body.date] || {})[mode || "normal"];
  if (minClicks !== undefined && body.clicks < minClicks) {
    return "Clicks below the minimum possible for today's puzzle";
  }
  if (body.clicks === 1 && body.timeSeconds < RANK_MIN_TIME_1_CLICK_SECONDS) {
    return "That time is too fast for a 1-click solve";
  }
  if (body.timeSeconds < body.clicks * RANK_MIN_SECONDS_PER_CLICK) {
    return "That time is too fast for that many clicks";
  }
  return null;
}


// --- League route compare (experimental 20 Dec 2026, promoted 21 Dec) ---
// Before ROUTE_COMPARE_PROMOTE_DATE only whitelisted players who opted in
// on the Experimental settings page may share a route. From that date
// (Asia/Singapore) sharing is on by default for league members, with a
// remembered opt-out. Emergency disable: set ROUTE_COMPARE_DISABLED to
// true (and the matching frontend constant) and redeploy/push — routes
// stop being stored or returned; scores and boards keep working.
const ROUTE_COMPARE_PROMOTE_DATE = "2026-12-21";
const ROUTE_COMPARE_DISABLED = false;
// Flip bonus points: same promotion date. Emergency disable: set
// FLIP_BONUS_DISABLED true here and in index.html, bump version,
// push/deploy — bonus stops counting/showing; scores keep working.
const FLIP_BONUS_PROMOTE_DATE = "2026-12-20";
const FLIP_BONUS_DISABLED = false;
function flipBonusPromoted(dateStr) {
  return !FLIP_BONUS_DISABLED && (dateStr || todayStr()) >= FLIP_BONUS_PROMOTE_DATE;
}
const ROUTE_MAX_HOPS = 20;
const ROUTE_MAX_TITLE = 160;
const ROUTE_MAX_SNIPPET = 240;
const ROUTE_MAX_SECTION = 120;
const ROUTE_LINK_TYPES = new Set(["body", "list", "table", "see_also"]);
function routeComparePromoted(dateStr) {
  return !ROUTE_COMPARE_DISABLED && (dateStr || todayStr()) >= ROUTE_COMPARE_PROMOTE_DATE;
}
// Canonical route endpoints per banked puzzle date (route[0] /
// route[last] in assets/puzzles.json). A shared route is only
// stored/shown for a date when its first hop starts and its last
// hop ends at that date's puzzle — a finish just after midnight
// SGT on yesterday's puzzle must never surface as today's route
// (Matty, 31 Dec 2026: 30 Dec route stored under 31 Dec).
// ADD each new puzzle's endpoints here when it is banked, beside
// RANK_MIN_CLICKS. Dates not listed are not endpoint-checked.
const PUZZLE_ROUTE_ENDPOINTS = {
  "2026-11-30": ["Teh tarik", "Haw Par Villa"],
  "2026-12-01": ["Popiah", "Gardens by the Bay"],
  "2026-12-02": ["Laksa", "Hill Street, Singapore"],
  "2026-12-03": ["COVID-19", "National Registration Identity Card"],
  "2026-12-04": ["Mama shop", "NEWater"],
  "2026-12-05": ["Gardens by the Bay", "Lor mee"],
  "2026-12-06": ["Kiasu", "Karung guni"],
  "2026-12-07": ["Yellow Ribbon Project", "Charles & Keith"],
  "2026-12-08": ["Singapore Crocodile Farm", "Crystal Jade"],
  "2026-12-09": ["Ang Mo Kio", "Malay Heritage Centre"],
  "2026-12-10": ["Old Chang Kee", "Killiney Kopitiam"],
  "2026-12-11": ["Science Centre Singapore", "Under One Roof (Singaporean TV series)"],
  "2026-12-12": ["Henderson Waves", "Wild Wild Wet"],
  "2026-12-13": ["KrisFlyer", "Ah Boys to Men"],
  "2026-12-14": ["Samsui women", "Phua Chu Kang Pte Ltd"],
  "2026-12-15": ["Tiger Beer", "Milo dinosaur"],
  "2026-12-16": ["Tembusu", "Toto (lottery)"],
  "2026-12-17": ["Chingay parade", "Gong Cha"],
  "2026-12-18": ["Eu Yan Sang", "Zoe Tay"],
  "2026-12-19": ["Mahjong", "Home (Kit Chan song)"],
  "2026-12-20": ["PayNow", "Pan Island Expressway"],
  "2026-12-21": ["National Library Board", "Satay bee hoon"],
  "2026-12-22": ["Kopitiam", "Community Development Council Vouchers Scheme"],
  "2026-12-23": ["CapitaLand", "Build-to-Order (Singapore)"],
  "2026-12-24": ["Bugis Junction", "Mark Lee (Singaporean actor)"],
  "2026-12-25": ["Singapore Oceanarium", "Sheng Siong"],
  "2026-12-26": ["Teochew people", "Bishan otter family"],
  "2026-12-27": ["Secretlab", "MasterChef Singapore"],
  "2026-12-28": ["Singapore Customs", "BreadTalk"],
  "2026-12-29": ["Written Hokkien", "Pasar malam"],
  "2026-12-30": ["Racial Harmony Day", "Singapore Marathon"],
  "2026-12-31": ["Jack Neo", "Trust Bank (Singapore)"],
  "2027-01-01": ["Ann Siang Hill", "Singapore Fireworks Celebrations"],
  "2027-01-02": ["Okto", "Lasalle College of the Arts"],
  "2027-01-03": ["Singapore FA", "Sakae Sushi"],
  "2027-01-04": ["Nanyang Polytechnic", "Aftershock PC"],
  "2027-01-05": ["Cross Island Line", "National Pledge (Singapore)"],
  "2027-01-06": ["Tharman Shanmugaratnam", "Outward Bound Singapore"],
  "2027-01-07": ["Coney Island, Singapore", "Lorong Boys"],
  "2027-01-08": ["Razer Inc.", "Singapore passport"],
  "2027-01-09": ["Crazy Rich Asians", "Straits Times Index"],
  "2027-01-10": ["Temasek Holdings", "Ah Beng"],
  "2027-01-11": ["Singapore Cable Car", "Tze char"],
};
function normRouteTitle(t) {
  return String(t || "").replace(/_/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
}
function routeMatchesPuzzleDate(route, date) {
  const ends = PUZZLE_ROUTE_ENDPOINTS[date];
  if (!ends) return true;
  const hops = route && route.hops;
  if (!Array.isArray(hops) || !hops.length) return false;
  return normRouteTitle(hops[0].from) === normRouteTitle(ends[0]) &&
    normRouteTitle(hops[hops.length - 1].to) === normRouteTitle(ends[1]);
}
function cleanRouteText(v, max) {
  if (typeof v !== "string") return null;
  const t = v.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.length > max) return null;
  return t;
}
// Validate + normalise a shared route. Returns {route} or {error}.
// Route shape: {v:1, hops:[{from,to,display?,type,section?,snippet,anchor?}]}
function validateSharedRoute(raw, clicks) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "Route is required" };
  const hops = raw.hops;
  if (!Array.isArray(hops) || !hops.length || hops.length > ROUTE_MAX_HOPS) {
    return { error: "Route must have 1-20 hops" };
  }
  if (Number.isInteger(clicks) && hops.length !== clicks) {
    return { error: "Route hops must match clicks" };
  }
  const out = [];
  for (const h of hops) {
    if (!h || typeof h !== "object") return { error: "Route hop is invalid" };
    const from = cleanRouteText(h.from, ROUTE_MAX_TITLE);
    const to = cleanRouteText(h.to, ROUTE_MAX_TITLE);
    if (!from || !to) return { error: "Route titles are invalid" };
    const type = ROUTE_LINK_TYPES.has(h.type) ? h.type : "body";
    let snippet = typeof h.snippet === "string"
      ? h.snippet.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() : "";
    if (snippet.length > ROUTE_MAX_SNIPPET) return { error: "Route snippet is too long" };
    const hop = { from, to, type, snippet };
    const display = cleanRouteText(h.display, ROUTE_MAX_TITLE);
    if (display && display !== to) hop.display = display;
    const section = cleanRouteText(h.section, ROUTE_MAX_SECTION);
    if (section) hop.section = section;
    const anchor = cleanRouteText(h.anchor, ROUTE_MAX_TITLE);
    if (anchor) hop.anchor = anchor;
    out.push(hop);
  }
  for (let i = 1; i < out.length; i++) {
    if (out[i].from !== out[i - 1].to) return { error: "Route hops do not join up" };
  }
  return { route: { v: 1, hops: out } };
}
async function routeSharingAllowed(env, deviceId, experimentalOptIn, dateStr) {
  if (ROUTE_COMPARE_DISABLED) return false;
  // Sharing is always on for league members (Andrew, 21 Dec 2026:
  // no opt-out). Any legacy route_share_prefs row is ignored.
  if (routeComparePromoted(dateStr)) return true;
  if (!experimentalOptIn) return false;
  const row = await env.DB.prepare(
    "SELECT player_id FROM experiments_whitelist WHERE player_id=?"
  ).bind(deviceId).first().catch(() => null);
  return !!row;
}
// Store a route if allowed and valid. Never throws: a bad route must
// not lose the player's score. Returns true when stored.
// Temporary make-up grants (24 Dec 2026, Matty missed 23 Dec):
// a row in makeup_grants lets exactly one device submit an official
// score for one past date until expires_at. Grants are created and
// removed directly in D1 by Andrew/Luna; there is no public endpoint
// to create one, and the device ID never appears in frontend code.
// Server-to-phone history sync (25 Dec 2026, Andrew only): a row in
// history_sync_grants lets exactly that device fetch its own ranking
// rows so the phone can backfill missing local history/streak after
// an admin insert. Grants live only in D1; no device ID in code, and
// devices without a grant get {active:false, entries:[]}.
async function historySyncGrant(env, deviceId) {
  try {
    const row = await env.DB.prepare(
      "SELECT player_id FROM history_sync_grants WHERE player_id=? AND (expires_at IS NULL OR expires_at>?)"
    ).bind(deviceId, Date.now()).first();
    return !!row;
  } catch (e) { return false; }
}
async function makeupGrant(env, deviceId, date) {
  try {
    const row = await env.DB.prepare(
      "SELECT date, expires_at FROM makeup_grants WHERE player_id=? AND date=? AND expires_at>?"
    ).bind(deviceId, date, Date.now()).first();
    return row || null;
  } catch (e) { return null; }
}
async function maybeStoreSharedRoute(env, deviceId, date, clicks, rawRoute, experimentalOptIn) {
  try {
    if (!rawRoute) return false;
    if (date !== todayStr() && !(await makeupGrant(env, deviceId, date))) return false;
    if (!(await routeSharingAllowed(env, deviceId, experimentalOptIn, date))) return false;
    const v = validateSharedRoute(rawRoute, clicks);
    if (v.error) return false;
    // Wrong-puzzle route (e.g. yesterday's puzzle finished after
    // midnight and submitted under today): keep the score, never
    // store the route under this date.
    if (!routeMatchesPuzzleDate(v.route, date)) return false;
    await env.DB.prepare(
      "INSERT INTO shared_routes (date, mode, player_id, route_json, submitted_at) VALUES (?, 'normal', ?, ?, ?) " +
      "ON CONFLICT(date, mode, player_id) DO UPDATE SET route_json=excluded.route_json, submitted_at=excluded.submitted_at"
    ).bind(date, deviceId, JSON.stringify(v.route), Date.now()).run();
    return true;
  } catch (e) { return false; }
}
async function viewerUnlockedToday(env, deviceId, today) {
  const ranked = await env.DB.prepare(
    "SELECT player_id FROM rankings WHERE date=? AND mode='normal' AND player_id=?"
  ).bind(today, deviceId).first().catch(() => null);
  if (ranked) return true;
  const gaveUp = await env.DB.prepare(
    "SELECT player_id FROM today_unlocks WHERE date=? AND player_id=?"
  ).bind(today, deviceId).first().catch(() => null);
  return !!gaveUp;
}

// Rank order: combined score (clicks + hints, lowest wins), then
// fewest clicks, then fastest time, then earliest submission.
// player_id is only a final deterministic tiebreaker for entries that
// tie on everything else (the KV version left that order unspecified).
const RANK_ORDER =
  "(clicks + hints) ASC, clicks ASC, time_seconds ASC, submitted_at ASC, player_id ASC";
const RANK_COLUMNS =
  "player_id, clicks, hints, time_seconds, submitted_at";

function rankEntryFromRow(row) {
  return {
    deviceId: row.player_id,
    clicks: row.clicks,
    hints: row.hints,
    timeSeconds: row.time_seconds,
    submittedAt: row.submitted_at,
  };
}

// Public shape for the leaderboard: rank + score only, never deviceId.
function rankTopFromRows(rows) {
  return rows.map((row, i) => ({
    rank: i + 1,
    clicks: row.clicks,
    hints: row.hints,
    timeSeconds: row.time_seconds,
  }));
}

async function getRankTotal(env, date, mode) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM rankings WHERE date = ? AND mode = ?"
  ).bind(date, mode).first();
  return num(row && row.total);
}

async function getRankTop(env, date, mode) {
  const { results } = await env.DB.prepare(
    "SELECT " + RANK_COLUMNS + " FROM rankings WHERE date = ? AND mode = ? " +
    "ORDER BY " + RANK_ORDER + " LIMIT 10"
  ).bind(date, mode).all();
  return rankTopFromRows(results || []);
}

async function getRankEntry(env, date, mode, deviceId) {
  const row = await env.DB.prepare(
    "SELECT " + RANK_COLUMNS + " FROM rankings " +
    "WHERE date = ? AND mode = ? AND player_id = ?"
  ).bind(date, mode, deviceId).first();
  return row ? rankEntryFromRow(row) : null;
}

// 1-based rank of an entry, or null when it has no entry. Counts the
// entries strictly ahead of it under RANK_ORDER.
async function getRankOfEntry(env, date, mode, entry) {
  const score = entry.clicks + entry.hints;
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS ahead FROM rankings WHERE date = ? AND mode = ? AND (" +
    "  (clicks + hints) < ?" +
    "  OR ((clicks + hints) = ? AND clicks < ?)" +
    "  OR ((clicks + hints) = ? AND clicks = ? AND time_seconds < ?)" +
    "  OR ((clicks + hints) = ? AND clicks = ? AND time_seconds = ? AND submitted_at < ?)" +
    "  OR ((clicks + hints) = ? AND clicks = ? AND time_seconds = ? AND submitted_at = ? AND player_id < ?)" +
    ")"
  ).bind(
    date, mode,
    score,
    score, entry.clicks,
    score, entry.clicks, entry.timeSeconds,
    score, entry.clicks, entry.timeSeconds, entry.submittedAt,
    score, entry.clicks, entry.timeSeconds, entry.submittedAt, entry.deviceId
  ).first();
  return num(row && row.ahead) + 1;
}

async function getRankOfDevice(env, date, mode, deviceId) {
  const entry = await getRankEntry(env, date, mode, deviceId);
  if (!entry) return null;
  return getRankOfEntry(env, date, mode, entry);
}

async function getRankEntryAtRank(env, date, mode, rank) {
  const row = await env.DB.prepare(
    "SELECT " + RANK_COLUMNS + " FROM rankings WHERE date = ? AND mode = ? " +
    "ORDER BY " + RANK_ORDER + " LIMIT 1 OFFSET ?"
  ).bind(date, mode, rank - 1).first();
  return row ? rankEntryFromRow(row) : null;
}

async function getTotals(env) {
  const today = todayStr();
  const [totalsRes, dayRes] = await env.DB.batch([
    env.DB.prepare(
      "SELECT total_plays, total_unique FROM totals WHERE id = 1"
    ),
    env.DB.prepare(
      "SELECT plays, unique_players FROM daily_stats WHERE date = ?"
    ).bind(today),
  ]);
  const total = (totalsRes.results || [])[0] || {};
  const day = (dayRes.results || [])[0] || {};
  return {
    totalPlays: num(total.total_plays),
    totalUnique: num(total.total_unique),
    playsToday: num(day.plays),
    uniqueToday: num(day.unique_players),
    date: today, // SGT date these "today" figures belong to
  };
}


// --- Leagues ------------------------------------------------------------
// Auth model: deviceId is the bearer-equivalent identity (same trust
// model as rankings; no accounts). Invite codes are 80-bit random.
// Normal daily rank points derive from rankings mode='normal'.
// Flip bonus (experimental 20 Dec 2026, promoted 21 Dec): finishing
// the official Flip earns +1 bonus league point from 21 Dec onward,
// provisional on Today and frozen into Overall the next day. Before
// promotion it is a shadow preview only for whitelisted experimental
// viewers and never counts. Durations 7/14/30 only. Friends leagues and
// rematches start tomorrow SGT. Singapore League is a public rolling
// 30-day round anchored 2026-12-09, created lazily by the Worker.
const LEAGUE_DURATIONS = [7, 14, 30];
const SG_EMOJI_IDS = ["kaya-toast", "laksa", "chicken-rice", "chilli-crab", "satay", "ice-kachang", "durian", "curry-puff", "prata", "bak-kut-teh", "carrot-cake", "hokkien-mee", "rojak", "nasi-lemak", "ang-ku-kueh", "tutu-kueh", "kopi-cup", "teh-tarik", "teh-c-siew-dai", "bubble-tea", "milo-dinosaur", "bandung", "hup-seng-crackers", "mamee-snack", "yakult", "jiu-chen-gao", "iced-gem-biscuits", "white-rabbit-candy", "ice-cream-wafer", "michael-jackson-drink", "mommom-sweet", "merlion", "marina-bay-sands", "supertree", "hdb-block", "singapore-flyer", "chinatown-lantern", "esplanade", "artscience-museum", "jewel-changi-waterfall", "henderson-waves", "haw-par-villa-tiger", "raffles-hotel", "kampong-glam-dome", "little-india-temple", "dragon-playground", "mama-shop", "orchid", "singapore-flag", "lion", "palm-tree", "kopitiam-stool", "void-deck-table", "tissue-packet-chope", "red-packet", "otter", "singapore-passport", "cdc-voucher", "lion-dance", "saf-helmet", "field-pack", "camo-uniform", "country-flag-eraser", "mrt-train", "sentosa-cable-car", "bumboat", "double-decker-bus", "ez-link-card", "erp-gantry", "bus-stop"];
function cleanEmoji(v){if(v===undefined||v===null||v==="")return null;return typeof v==="string"&&SG_EMOJI_IDS.includes(v)?v:undefined;}
const SG_ANCHOR = "2026-12-09";
function addDays(dateStr, days) {
  const [y,m,d]=dateStr.split("-").map(Number);
  return new Date(Date.UTC(y,m-1,d+days)).toISOString().slice(0,10);
}
function daysBetween(a,b){return Math.round((Date.parse(b+"T00:00:00Z")-Date.parse(a+"T00:00:00Z"))/86400000);}
function leagueStatus(l,today){return today<l.starts_on?"upcoming":today>l.ends_on?"finished":"active";}
function cleanLeagueName(v){return typeof v==="string"?v.trim().replace(/\s+/g," "):"";}
function leagueNameProblem(name){
  if(name.length<2||name.length>40)return "League name must be 2–40 characters";
  if(containsProfanity(name))return "Let's keep it friendly — please reword that";
  return null;
}
function nicknameProblem(nick){
  if(nick.length<2||nick.length>20)return "Nickname must be 2–20 characters";
  if(!/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(nick))return "Nickname can use letters, numbers, spaces, _ and -";
  if(containsProfanity(nick))return "Let's keep it friendly — please reword that";
  return null;
}
function randomCode(){
  const alphabet="ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);
  return [...bytes].map(b=>alphabet[b%alphabet.length]).join("");
}
function leaguePublic(l,today,memberCount){
  return {id:l.id,kind:l.kind,name:l.name,durationDays:l.duration_days,
    startsOn:l.starts_on,endsOn:l.ends_on,status:leagueStatus(l,today),
    memberCount:memberCount??undefined,
    daysLeft:Math.max(0,daysBetween(today,l.ends_on)+ (today<=l.ends_on?1:0))};
}
async function getLeague(env,id){
  return env.DB.prepare("SELECT * FROM leagues WHERE id=?").bind(id).first();
}
async function getMember(env,leagueId,deviceId){
  return env.DB.prepare("SELECT * FROM league_members WHERE league_id=? AND player_id=?").bind(leagueId,deviceId).first();
}
async function ensureSingaporeLeague(env,today){
  const offset=daysBetween(SG_ANCHOR,today);
  const season=Math.max(0,Math.floor(offset/30));
  const starts=addDays(SG_ANCHOR,season*30), ends=addDays(starts,29);
  const id="sg-"+starts;
  await env.DB.prepare(
    "INSERT OR IGNORE INTO leagues (id,kind,name,invite_code,creator_id,duration_days,starts_on,ends_on,created_at,rematch_of) VALUES (?,?,?,?,NULL,30,?,?,?,NULL)"
  ).bind(id,"singapore","Singapore League",null,starts,ends,Date.now()).run();
  return getLeague(env,id);
}
// Compute standings through throughDate (inclusive). Past completed
// days are materialised into league_daily_points on first tally after
// midnight and thereafter read from the snapshot (frozen). Overall
// standings freeze through yesterday — today is provisional and only
// shows on the Today tab. Missing a day = 0 (no row). Scores before a
// member's joined_on never count (late joiners start on 0).
function standingsFromDaily(members,daily,throughDate,today,flipBonusByDate){
  const byId=new Map((members||[]).map(m=>[m.player_id,{playerId:m.player_id,nickname:m.nickname,emoji:m.emoji||null,joinedOn:m.joined_on,points:0,flipBonus:0,wins:0,podiums:0,daysPlayed:0}]));
  for(const date of Object.keys(daily).sort()){
    if(date>throughDate)continue;
    for(const d of daily[date]){
      const m=byId.get(d.playerId);if(!m)continue;
      m.points+=d.points;m.daysPlayed+=1;
      if(date<today&&d.rank===1)m.wins+=1;
      if(date<today&&d.rank<=3)m.podiums+=1;
    }
  }
  // Flip bonus: +1 per league day from promotion date, only for
  // days on/after the member joined. Points include the bonus;
  // tiebreak unchanged (points, then daily wins, then nickname).
  for(const date of Object.keys(flipBonusByDate||{}).sort()){
    if(date>throughDate||!flipBonusPromoted(date))continue;
    for(const playerId of flipBonusByDate[date]){
      const m=byId.get(playerId);if(!m||date<m.joinedOn)continue;
      m.points+=1;m.flipBonus+=1;
    }
  }
  const standings=[...byId.values()].sort((a,b)=>b.points-a.points||b.wins-a.wins||a.nickname.localeCompare(b.nickname));
  standings.forEach((s,i)=>s.rank=i+1);
  return standings;
}
function leagueFrozenThrough(league,today){
  return today>league.ends_on?league.ends_on:addDays(today,-1);
}
async function leagueStandings(env,league,throughDate,today){
  const {results:members}=await env.DB.prepare(
    "SELECT * FROM league_members WHERE league_id=? ORDER BY joined_at ASC, nickname_key ASC"
  ).bind(league.id).all();
  const lastDate=throughDate<league.ends_on?throughDate:league.ends_on;
  const daily={}; // date -> [{playerId,rank,points,clicks,hints,timeSeconds}]
  if(lastDate>=league.starts_on){
    const {results:snaps}=await env.DB.prepare(
      "SELECT * FROM league_daily_points WHERE league_id=? AND date<=? ORDER BY date ASC, daily_rank ASC"
    ).bind(league.id,lastDate).all();
    const snappedDates=new Set((snaps||[]).map(s=>s.date));
    const {results:scores}=await env.DB.prepare(
      "SELECT r.* FROM rankings r JOIN league_members m ON m.league_id=? AND m.player_id=r.player_id "+
      "WHERE r.mode='normal' AND r.date>=? AND r.date<=? AND r.date>=m.joined_on ORDER BY r.date ASC, "+RANK_ORDER.replaceAll("clicks","r.clicks").replaceAll("hints","r.hints").replaceAll("time_seconds","r.time_seconds").replaceAll("submitted_at","r.submitted_at").replaceAll("player_id","r.player_id")
    ).bind(league.id,league.starts_on,lastDate).all();
    const byDate={};
    for(const s of scores||[])(byDate[s.date]??=[]).push(s);
    for(const date of Object.keys(byDate).sort()){
      const rows=byDate[date], n=rows.length;
      daily[date]=rows.map((s,i)=>({playerId:s.player_id,rank:i+1,points:n-i,clicks:s.clicks,hints:s.hints,timeSeconds:s.time_seconds}));
      if(date<today && !snappedDates.has(date)){
        await env.DB.batch(daily[date].map(d=>env.DB.prepare(
          "INSERT OR IGNORE INTO league_daily_points (league_id,date,player_id,daily_rank,points) VALUES (?,?,?,?,?)"
        ).bind(league.id,date,d.playerId,d.rank,d.points)));
      }
    }
    // Frozen snapshot wins over recomputation for past dates.
    for(const s of snaps||[]){
      if(s.date>=today)continue;
      const arr=daily[s.date]||[];
      const found=arr.find(d=>d.playerId===s.player_id);
      if(found){found.rank=s.daily_rank;found.points=s.points;}
    }
  }
  const flipBonusByDate={}; // date -> [playerId] official Flip finishers
  if(!FLIP_BONUS_DISABLED&&lastDate>=league.starts_on&&lastDate>=FLIP_BONUS_PROMOTE_DATE){
    const {results:flips}=await env.DB.prepare(
      "SELECT r.date,r.player_id FROM rankings r JOIN league_members m ON m.league_id=? AND m.player_id=r.player_id "+
      "WHERE r.mode='flip' AND r.date>=? AND r.date<=? AND r.date>=m.joined_on"
    ).bind(league.id,league.starts_on>FLIP_BONUS_PROMOTE_DATE?league.starts_on:FLIP_BONUS_PROMOTE_DATE,lastDate).all();
    for(const f of flips||[])(flipBonusByDate[f.date]??=[]).push(f.player_id);
  }
  const standings=standingsFromDaily(members||[],daily,lastDate,today,flipBonusByDate);
  return {standings,daily,members:members||[],flipBonusByDate};
}
async function leagueSummary(env,league,deviceId,today){
  // Home/summary follow Overall: frozen through yesterday.
  const {standings}=await leagueStandings(env,league,leagueFrozenThrough(league,today),today);
  const me=standings.find(s=>s.playerId===deviceId)||null;
  const out={...leaguePublic(league,today,standings.length),
    myRank:me?me.rank:null,myPoints:me?me.points:null,myNickname:me?me.nickname:null,myEmoji:me?me.emoji:null};
  if(out.status==="finished"&&standings.length)out.winner={nickname:standings[0].nickname,emoji:standings[0].emoji,points:standings[0].points};
  return out;
}
async function leagueExperimentalBlocked(env,deviceId){
  if(env.LEAGUE_EXPERIMENTAL!=="1")return false;
  const row=await env.DB.prepare("SELECT player_id FROM experiments_whitelist WHERE player_id=?").bind(deviceId).first();
  return !row;
}
async function leagueRate(request,prefix,limit){
  const ip=request.headers.get("CF-Connecting-IP")||"unknown";
  const key=prefix+":"+(await sha256Hex(ip)).slice(0,16);
  return {key,exceeded:rateLimitExceeded(key,limit,3600000)};
}



// --- Funnel analytics ---------------------------------------------------
const FUNNEL_EVENTS = new Set(["home_view","play_start","first_click","second_click","hint_used","restart","finish","league_join","share_click","tutorial_start","tutorial_finish","flip_unlock","flip_play","league_create","invite_share","ranking_view","emoji_change","sg_home_popup_dismissed","league_points_popup_dismissed","league_board_view","home_exit"]);
const FUNNEL_MODES = new Set(["normal","flip","practice","tutorial","daily","past",""]);
async function isAdminDevice(env, deviceId) {
  if (!isValidDeviceId(deviceId)) return false;
  try {
    const row = await env.DB.prepare("SELECT player_id FROM admin_whitelist WHERE player_id=?").bind(deviceId.trim()).first();
    return !!row;
  } catch(e) { return false; }
}
function addDaysStr(dateStr, days) {
  const d = new Date(dateStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0,10);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Preflight for browsers calling from canlinkmeh.fyi.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // --- Read the per-day history ---------------------------------------
    // GET /history — array of {date, plays, unique} sorted by date,
    // one entry per Singapore day with recorded plays, including today.
    // Used by the game's "Our journey" graph page.
    if (request.method === "GET" && url.pathname === "/history") {
      try {
        const { results } = await env.DB.prepare(
          "SELECT date, plays, unique_players FROM daily_stats ORDER BY date ASC"
        ).all();
        const days = (results || []).map((row) => ({
          date: row.date,
          plays: num(row.plays),
          unique: num(row.unique_players),
        }));
        return json({ days });
      } catch (e) {
        return json({ error: "History unavailable" }, 500);
      }
    }

    // --- Read the public totals -------------------------------------------
    if (request.method === "GET" && (url.pathname === "/stats" || url.pathname === "/")) {
      try {
        return json(await getTotals(env));
      } catch (e) {
        return json({ error: "Stats unavailable" }, 500);
      }
    }

    // --- Record one play ---------------------------------------------------
    if (request.method === "POST" && url.pathname === "/play") {
      // Only the game site may record plays. Browsers send Origin; curl
      // and other non-browser callers send none, so allow a missing
      // Origin only when it is not a browser-style cross-site call.
      // (This stops other websites embedding the endpoint; it does not
      // stop someone deliberately curling it — see the rate limit below.)
      const origin = request.headers.get("Origin");
      if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: "Origin not allowed" }, 403);
      }

      let kind = "daily";
      let deviceId = null;
      try {
        const body = await request.json();
        if (body && (body.kind === "daily" || body.kind === "tutorial")) {
          kind = body.kind;
        }
        if (body && isValidDeviceId(body.deviceId)) {
          deviceId = body.deviceId.trim();
        }
      } catch (e) {
        // Empty / malformed body: treat as a daily play, don't fail.
      }

      // Visitor identity: the game's fixed random device ID (the same
      // one rankings use, canlinkmeh:device-id:v1). It survives
      // wifi <-> mobile-data switches, so one player counts once
      // however they connect. The stored total_unique carries the
      // pre-device-ID baseline; it only grows for identities never
      // seen before. Calls with no (or an invalid) deviceId — e.g.
      // old cached game versions — fall back to the IP-hash identity,
      // exactly as the KV version's u:/seen: keys did, so they still
      // count and never break.
      // request.headers.get("CF-Connecting-IP") is set by Cloudflare.
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const today = todayStr();
      const visitorHash = await sha256Hex(ip + "|" + today);
      const everHash = await sha256Hex(ip);
      const dailyIdentity = deviceId || visitorHash;
      const everIdentity = deviceId || everHash;

      // Light rate limit: max 10 plays per visitor per minute,
      // in-memory (see header). Checked before any DB write.
      const rlKey = "play:" + visitorHash.slice(0, 16);
      if (rateLimitExceeded(rlKey, 10, 60000)) {
        return json({ error: "Rate limited, try again in a minute" }, 429);
      }

      try {
        // One batch = one transaction. The counter upserts run first
        // and compute their unique increment from whether the dedupe
        // row already exists; the dedupe inserts run after, in the
        // same transaction, so a concurrent play from the same
        // identity either sees the row or is the one that creates it.
        const [dayRes, totalRes] = await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO daily_stats (date, plays, unique_players) VALUES (?, 1, " +
            "  CASE WHEN EXISTS (SELECT 1 FROM daily_players WHERE date = ? AND player_id = ?) THEN 0 ELSE 1 END) " +
            "ON CONFLICT(date) DO UPDATE SET plays = plays + 1, " +
            "  unique_players = unique_players + excluded.unique_players " +
            "RETURNING plays, unique_players"
          ).bind(today, today, dailyIdentity),
          env.DB.prepare(
            "INSERT INTO totals (id, total_plays, total_unique) VALUES (1, 1, " +
            "  CASE WHEN EXISTS (SELECT 1 FROM players WHERE player_id = ?) THEN 0 ELSE 1 END) " +
            "ON CONFLICT(id) DO UPDATE SET total_plays = total_plays + 1, " +
            "  total_unique = total_unique + excluded.total_unique " +
            "RETURNING total_plays, total_unique"
          ).bind(everIdentity),
          env.DB.prepare(
            "INSERT OR IGNORE INTO daily_players (date, player_id) VALUES (?, ?)"
          ).bind(today, dailyIdentity),
          env.DB.prepare(
            "INSERT OR IGNORE INTO players (player_id, first_seen_date) VALUES (?, ?)"
          ).bind(everIdentity, today),
        ]);
        rateLimitRecord(rlKey, 60000);
        const day = (dayRes.results || [])[0] || {};
        const total = (totalRes.results || [])[0] || {};
        return json({
          ok: true,
          kind,
          totalPlays: num(total.total_plays),
          totalUnique: num(total.total_unique),
          playsToday: num(day.plays),
          uniqueToday: num(day.unique_players),
          date: today,
        });
      } catch (e) {
        // Fail quietly — the game must never break because counting
        // failed.
        return json({ error: "Could not record play, try again later" }, 503);
      }
    }

    // --- Feedback ---------------------------------------------------------
    // POST /feedback — submit rating (1–5) + message + optional name.
    if (request.method === "POST" && url.pathname === "/feedback") {
      const origin = request.headers.get("Origin");
      if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: "Origin not allowed" }, 403);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "Invalid JSON" }, 400);
      }
      const rating = body && body.rating;
      const message = body && typeof body.message === "string" ? body.message.trim() : "";
      const name = body && typeof body.name === "string" ? body.name.trim() : "";
      const problem = feedbackProblem(rating, message, name);
      if (problem) return json({ error: problem }, 400);

      // Rate limit: max 3 feedbacks per IP per hour, in-memory.
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const fbRlKey = "feedback:" + (await sha256Hex(ip)).slice(0, 16);
      if (rateLimitExceeded(fbRlKey, 3, 3600000)) {
        return json({ error: "Too many — please try again later" }, 429);
      }

      const id = Date.now().toString(36) + "-" + crypto.randomUUID().slice(0, 8);
      const entry = {
        id,
        rating,
        message: message.slice(0, 500),
        name: name.slice(0, 50),
        date: todayStr(),
        ts: Date.now(),
      };
      try {
        await env.DB.prepare(
          "INSERT INTO feedback (id, rating, message, name, date, ts) VALUES (?, ?, ?, ?, ?, ?)"
        ).bind(entry.id, entry.rating, entry.message, entry.name, entry.date, entry.ts).run();
        rateLimitRecord(fbRlKey, 3600000);
        return json({ ok: true, id });
      } catch (e) {
        return json({ error: "Could not save feedback, try again later" }, 503);
      }
    }

    // GET /feedback — public list, newest first, with average + counts.
    if (request.method === "GET" && url.pathname === "/feedback") {
      try {
        const [aggRes, listRes] = await env.DB.batch([
          env.DB.prepare(
            "SELECT COUNT(*) AS total, COALESCE(SUM(rating), 0) AS rating_sum, " +
            "COALESCE(SUM(CASE WHEN rating = 1 THEN 1 ELSE 0 END), 0) AS c1, " +
            "COALESCE(SUM(CASE WHEN rating = 2 THEN 1 ELSE 0 END), 0) AS c2, " +
            "COALESCE(SUM(CASE WHEN rating = 3 THEN 1 ELSE 0 END), 0) AS c3, " +
            "COALESCE(SUM(CASE WHEN rating = 4 THEN 1 ELSE 0 END), 0) AS c4, " +
            "COALESCE(SUM(CASE WHEN rating = 5 THEN 1 ELSE 0 END), 0) AS c5 " +
            "FROM feedback"
          ),
          env.DB.prepare(
            "SELECT id, rating, message, name, date FROM feedback " +
            "ORDER BY ts DESC, id ASC LIMIT 100"
          ),
        ]);
        const agg = (aggRes.results || [])[0] || {};
        const total = num(agg.total);
        const counts = {
          1: num(agg.c1), 2: num(agg.c2), 3: num(agg.c3),
          4: num(agg.c4), 5: num(agg.c5),
        };
        const average = total ? Math.round((num(agg.rating_sum) / total) * 10) / 10 : 0;
        return json({
          feedback: (listRes.results || []).map((e) => ({
            id: e.id, rating: e.rating, message: e.message,
            name: e.name || "", date: e.date || "",
          })),
          total, average, counts,
        });
      } catch (e) {
        return json({ error: "Feedback unavailable" }, 500);
      }
    }

    // DELETE /feedback?id=<id> — admin only. Requires header
    // X-Admin-Key equal to the FEEDBACK_ADMIN_KEY Worker secret.
    // Used by the maker (via Muse) to remove improper feedback.
    if (request.method === "DELETE" && url.pathname === "/feedback") {
      const adminKey = env.FEEDBACK_ADMIN_KEY;
      if (!adminKey) {
        return json({ error: "Delete is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "Not authorized" }, 401);
      }
      const id = url.searchParams.get("id") || "";
      if (!id || !/^[a-z0-9-]+$/i.test(id)) {
        return json({ error: "A valid feedback id is required" }, 400);
      }
      try {
        await env.DB.prepare(
          "DELETE FROM feedback WHERE id = ?"
        ).bind(id).run();
        return json({ ok: true, id });
      } catch (e) {
        return json({ error: "Could not delete feedback" }, 503);
      }
    }

    // --- Anonymous daily rankings ------------------------------------
    // POST /rank — submit one score for TODAY's daily puzzle.
    // Body: {date: "YYYY-MM-DD", deviceId, clicks, hints, timeSeconds},
    // plus optional mode: "flip" for the flip board (mode absent or
    // "normal" is the normal board; ?mode=flip is also accepted, but
    // body and query must not disagree). One entry per device ID per
    // date per mode: a second submission from the same device for the
    // same date and mode is kept out by the primary key — it returns
    // the existing entry's rank instead of overwriting it (replays
    // don't count). Response: {ok, date, mode, rank, total, top: [...]}
    // where top is the top 10 as {rank, clicks, hints, timeSeconds}.
    // mode is always echoed so the game can detect a Worker that
    // ignored it.
    // GET /makeup?deviceId=... — does this device hold an unexpired
    // make-up grant for a past date? Answers only about the caller.
    if (request.method === "GET" && url.pathname === "/makeup") {
      const deviceId = (url.searchParams.get("deviceId") || "").trim();
      if (!isValidDeviceId(deviceId)) return json({ active: false });
      try {
        const row = await env.DB.prepare(
          "SELECT date, expires_at FROM makeup_grants WHERE player_id=? AND expires_at>? ORDER BY expires_at ASC LIMIT 1"
        ).bind(deviceId, Date.now()).first();
        if (!row) return json({ active: false });
        const done = await env.DB.prepare(
          "SELECT mode FROM rankings WHERE player_id=? AND date=?"
        ).bind(deviceId, row.date).all();
        const modes = (done.results || []).map((r) => r.mode);
        return json({ active: true, date: row.date, expiresAt: row.expires_at,
          normalDone: modes.includes("normal"), flipDone: modes.includes("flip") });
      } catch (e) { return json({ active: false }); }
    }
    // GET /rank/mine?deviceId=... — own ranking rows for local
    // history backfill, ONLY for devices holding a history-sync
    // grant (Andrew). Everyone else: active:false, no rows.
    if (request.method === "GET" && url.pathname === "/rank/mine") {
      const deviceId = (url.searchParams.get("deviceId") || "").trim();
      if (!isValidDeviceId(deviceId)) return json({ active: false, entries: [] });
      try {
        if (!(await historySyncGrant(env, deviceId))) {
          return json({ active: false, entries: [] });
        }
        const { results } = await env.DB.prepare(
          "SELECT date, mode, clicks, hints, time_seconds, submitted_at FROM rankings " +
          "WHERE player_id=? ORDER BY date ASC, mode ASC LIMIT 500"
        ).bind(deviceId).all();
        return json({
          active: true,
          entries: (results || []).map((r) => ({
            date: r.date, mode: r.mode, clicks: r.clicks, hints: r.hints,
            timeSeconds: r.time_seconds, submittedAt: r.submitted_at,
          })),
        });
      } catch (e) { return json({ active: false, entries: [] }); }
    }
    if (request.method === "POST" && url.pathname === "/rank") {
      const origin = request.headers.get("Origin");
      if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: "Origin not allowed" }, 403);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "Invalid JSON" }, 400);
      }
      // Mode may come from the body (preferred) or the query string;
      // if both are given they must agree. An invalid or conflicting
      // mode is rejected, never silently treated as the normal board.
      // Resolved before validation so the minimum-clicks guard checks
      // the right board; a bogus body mode still fails in rankProblem.
      const queryModeRaw = url.searchParams.get("mode");
      const queryMode = parseRankMode(queryModeRaw);
      if (queryMode === null) {
        return json({ error: "Mode must be 'normal' or 'flip'" }, 400);
      }
      const bodyMode = parseRankMode(body && body.mode);
      const queryModePresent = queryModeRaw !== null && queryModeRaw !== "";
      const bodyModePresent =
        !!body && body.mode !== undefined && body.mode !== null && body.mode !== "";
      if (queryModePresent && bodyModePresent && queryMode !== bodyMode) {
        return json({ error: "Mode in body and query disagree" }, 400);
      }
      const mode = bodyModePresent ? bodyMode : queryMode;
      const grant = (body && isRealDateStr(body.date) && isValidDeviceId(body.deviceId) && body.date < todayStr())
        ? await makeupGrant(env, body.deviceId.trim(), body.date) : null;
      const problem = rankProblem(body, mode, !!grant);
      if (problem) return json({ error: problem }, 400);

      const date = body.date;
      const deviceId = body.deviceId.trim();

      // Rate limit: max 5 submissions per IP per hour, in-memory,
      // shared across normal and flip submissions. Checked before
      // the insert; a duplicate submission does not burn allowance
      // (the allowance is recorded only when a row is inserted).
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const rlKey = "rank:" + (await sha256Hex(ip)).slice(0, 16);
      if (rateLimitExceeded(rlKey, RANK_MAX_SUBMITS_PER_IP_PER_HOUR, 3600000)) {
        return json({ error: "Too many — please try again later" }, 429);
      }

      try {
        const inserted = await env.DB.prepare(
          "INSERT OR IGNORE INTO rankings " +
          "(date, mode, player_id, clicks, hints, time_seconds, submitted_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?)"
        ).bind(
          date, mode, deviceId,
          body.clicks, body.hints, body.timeSeconds, Date.now()
        ).run();
        const isDuplicate = !inserted.meta || inserted.meta.changes === 0;
        if (!isDuplicate) rateLimitRecord(rlKey, 3600000);
        if (!isDuplicate && grant && mode === "normal") {
          // Wed points were already frozen into league_daily_points
          // without this score; drop that date's snapshot for the
          // player's leagues so standings recompute (and re-freeze)
          // with the make-up score included for everyone.
          await env.DB.prepare(
            "DELETE FROM league_daily_points WHERE date=? AND league_id IN (SELECT league_id FROM league_members WHERE player_id=?)"
          ).bind(date, deviceId).run().catch(() => null);
        }

        const routeStored = mode === "normal"
          ? await maybeStoreSharedRoute(env, deviceId, date, body.clicks, body.route, body.routeCompareExperimental === true)
          : false;
        const [rank, total, top] = await Promise.all([
          getRankOfDevice(env, date, mode, deviceId),
          getRankTotal(env, date, mode),
          getRankTop(env, date, mode),
        ]);
        const result = { ok: true, date, mode, rank, total, top, routeStored };
        if (isDuplicate) {
          // Same shape as the KV version: duplicate flag present only
          // on a duplicate, ahead of date in key order.
          return json({
            ok: true,
            duplicate: true,
            date,
            mode,
            rank,
            total,
            top,
            routeStored,
          });
        }
        return json(result);
      } catch (e) {
        return json({ error: "Could not save score, try again later" }, 503);
      }
    }

    // GET /rank?date=YYYY-MM-DD[&deviceId=...][&mode=flip] — the top
    // 10 for one day (the flip board with mode=flip; mode absent or
    // "normal" is the normal board, any other mode is a 400). date
    // defaults to today (SGT). Boards exist from
    // 2026-12-04 onward; earlier or future dates are rejected.
    // When deviceId is supplied, the response also carries that
    // player's rank (null when they have no entry that day).
    // Every response echoes mode, so the game can detect a Worker
    // that ignored mode=flip (no mode field in its answer).
    if (request.method === "GET" && url.pathname === "/rank") {
      const mode = parseRankMode(url.searchParams.get("mode"));
      if (mode === null) {
        return json({ error: "Mode must be 'normal' or 'flip'" }, 400);
      }
      // Multi-day ranks (Screen 20): GET /rank?deviceId=...&dates=d1,d2,...
      // (add &mode=flip for flip-board ranks). One call for a whole
      // history page (up to 5 dates). Returns
      // {deviceId, mode, days: [{date, mode, rank, total}]} — rank + total only,
      // no top 10s, and only for the dates where this device has an
      // entry on a board that exists. Dates before the 4 Dec launch
      // or in the future are skipped (no board); a malformed date
      // or deviceId is a 400. An empty days list is a 200, not an
      // error — a device with no entries on those days simply has
      // no ranks to show.
      const datesParam = url.searchParams.get("dates");
      if (datesParam !== null) {
        const deviceId = (url.searchParams.get("deviceId") || "").trim();
        if (!isValidDeviceId(deviceId)) {
          return json({ error: "A valid deviceId is required" }, 400);
        }
        const seen = {};
        const dates = [];
        for (const part of datesParam.split(",")) {
          const d = part.trim();
          if (!d || seen[d]) continue;
          seen[d] = 1;
          if (!isRealDateStr(d)) {
            return json({ error: "Dates must be real dates in YYYY-MM-DD form" }, 400);
          }
          dates.push(d);
          if (dates.length >= 5) break;
        }
        if (!dates.length) {
          return json({ error: "At least one date is required" }, 400);
        }
        try {
          const days = [];
          for (const d of dates) {
            if (d < RANK_LAUNCH_DATE || d > todayStr()) continue;
            const rank = await getRankOfDevice(env, d, mode, deviceId);
            if (rank) {
              days.push({
                date: d, mode, rank,
                total: await getRankTotal(env, d, mode),
              });
            }
          }
          return json({ deviceId, mode, days });
        } catch (e) {
          return json({ error: "Rankings unavailable" }, 500);
        }
      }
      const date = url.searchParams.get("date") || todayStr();
      if (!isRealDateStr(date)) {
        return json({ error: "Date must be a real date in YYYY-MM-DD form" }, 400);
      }
      if (date < RANK_LAUNCH_DATE) {
        return json({ error: "Rankings start 4 Dec 2026 — there is no board before then" }, 400);
      }
      if (date > todayStr()) {
        return json({ error: "Date is in the future" }, 400);
      }
      const deviceId = url.searchParams.get("deviceId") || "";
      try {
        const [total, top] = await Promise.all([
          getRankTotal(env, date, mode),
          getRankTop(env, date, mode),
        ]);
        const result = { date, mode, total, top };
        if (deviceId) {
          result.rank = await getRankOfDevice(env, date, mode, deviceId);
        }
        return json(result);
      } catch (e) {
        return json({ error: "Rankings unavailable" }, 500);
      }
    }

    // GET /admin/rank-device?date=YYYY-MM-DD&rank=N[&mode=flip] — admin only.
    // Look up the device ID behind one rank on one day's board
    // (the flip board with mode=flip; any other mode is a 400).
    // (e.g. find your own device ID from your rank). REQUIRES admin
    // key: header X-Admin-Key must equal the FEEDBACK_ADMIN_KEY
    // Worker secret, same as DELETE /feedback. date defaults to
    // today (SGT); rank is 1-based and required. Returns {date,
    // mode, rank, total, deviceId, clicks, hints, timeSeconds}. This
    // de-anonymises that one board position — anyone with the key
    // can map any rank to a device ID — so keep the key secret and
    // never call this from the game.
    if (request.method === "GET" && url.pathname === "/admin/rank-device") {
      const adminKey = env.FEEDBACK_ADMIN_KEY;
      if (!adminKey) {
        return json({ error: "Admin is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "Not authorized" }, 401);
      }
      const mode = parseRankMode(url.searchParams.get("mode"));
      if (mode === null) {
        return json({ error: "Mode must be 'normal' or 'flip'" }, 400);
      }
      const date = url.searchParams.get("date") || todayStr();
      if (!isRealDateStr(date)) {
        return json({ error: "Date must be a real date in YYYY-MM-DD form" }, 400);
      }
      if (date < RANK_LAUNCH_DATE) {
        return json({ error: "Rankings start 4 Dec 2026 — there is no board before then" }, 400);
      }
      if (date > todayStr()) {
        return json({ error: "Date is in the future" }, 400);
      }
      const rank = Number(url.searchParams.get("rank"));
      if (!Number.isInteger(rank) || rank < 1) {
        return json({ error: "Rank must be a whole number of 1 or more" }, 400);
      }
      try {
        const [entry, total] = await Promise.all([
          getRankEntryAtRank(env, date, mode, rank),
          getRankTotal(env, date, mode),
        ]);
        if (!entry) {
          return json({ error: "No entry at rank " + rank + " — only " + total + " on the board" }, 404);
        }
        return json({
          date,
          mode,
          rank,
          total,
          deviceId: entry.deviceId,
          clicks: entry.clicks,
          hints: entry.hints,
          timeSeconds: entry.timeSeconds,
        });
      } catch (e) {
        return json({ error: "Rankings unavailable" }, 500);
      }
    }

    // DELETE /admin/rank?date=YYYY-MM-DD&(rank=N|deviceId=...)[&mode=flip]
    // — admin only. Delete ONE ranking entry from one day's board
    // (the flip board with mode=flip; any other mode is a 400): the
    // entry currently at rank N, or the given device's entry. If
    // both rank and deviceId are given they must refer to the same
    // entry. REQUIRES admin key, same as DELETE /feedback.
    // date defaults to today (SGT). Returns {ok, date, mode, rank,
    // total, clicks, hints, timeSeconds} where rank is the deleted
    // entry's rank and total is the board size after deletion. The
    // device ID is never echoed. Only that one board row is
    // deleted — the experiments whitelist, the other mode's board,
    // and every other entry are untouched. Never call from the game.
    if (request.method === "DELETE" && url.pathname === "/admin/rank") {
      const adminKey = env.FEEDBACK_ADMIN_KEY;
      if (!adminKey) {
        return json({ error: "Admin is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "Not authorized" }, 401);
      }
      const mode = parseRankMode(url.searchParams.get("mode"));
      if (mode === null) {
        return json({ error: "Mode must be 'normal' or 'flip'" }, 400);
      }
      const date = url.searchParams.get("date") || todayStr();
      if (!isRealDateStr(date)) {
        return json({ error: "Date must be a real date in YYYY-MM-DD form" }, 400);
      }
      if (date < RANK_LAUNCH_DATE) {
        return json({ error: "Rankings start 4 Dec 2026 — there is no board before then" }, 400);
      }
      if (date > todayStr()) {
        return json({ error: "Date is in the future" }, 400);
      }
      const rankParam = url.searchParams.get("rank");
      const deviceId = (url.searchParams.get("deviceId") || "").trim();
      let rank = null;
      if (rankParam !== null && rankParam !== "") {
        rank = Number(rankParam);
        if (!Number.isInteger(rank) || rank < 1) {
          return json({ error: "Rank must be a whole number of 1 or more" }, 400);
        }
      }
      if (deviceId && !isValidDeviceId(deviceId)) {
        return json({ error: "A valid deviceId is required" }, 400);
      }
      if (rank === null && !deviceId) {
        return json({ error: "Rank or deviceId is required" }, 400);
      }
      try {
        let entry = null;
        let entryRank = null;
        if (deviceId) {
          entry = await getRankEntry(env, date, mode, deviceId);
          if (!entry) {
            return json({ error: "No entry for that device on the board" }, 404);
          }
          entryRank = await getRankOfEntry(env, date, mode, entry);
          if (rank !== null && rank !== entryRank) {
            return json({ error: "Rank and deviceId do not match — that device is at rank " + entryRank }, 400);
          }
        } else {
          entryRank = rank;
          entry = await getRankEntryAtRank(env, date, mode, rank);
          if (!entry) {
            const total = await getRankTotal(env, date, mode);
            return json({ error: "No entry at rank " + rank + " — only " + total + " on the board" }, 404);
          }
        }
        await env.DB.prepare(
          "DELETE FROM rankings WHERE date = ? AND mode = ? AND player_id = ?"
        ).bind(date, mode, entry.deviceId).run();
        const total = await getRankTotal(env, date, mode);
        return json({
          ok: true,
          date,
          mode,
          rank: entryRank,
          total,
          clicks: entry.clicks,
          hints: entry.hints,
          timeSeconds: entry.timeSeconds,
        });
      } catch (e) {
        return json({ error: "Rankings unavailable" }, 500);
      }
    }

    // --- Experimental features whitelist -------------------------------
    // GET /experiments?deviceId=... — is this device whitelisted for
    // experimental features (e.g. the search bar)? Reads the
    // experiments_whitelist table; an empty table means nobody is
    // whitelisted. Public read, but it only answers about the one
    // device ID asked — never the whole list.
    if (request.method === "GET" && url.pathname === "/experiments") {
      const deviceId = (url.searchParams.get("deviceId") || "").trim();
      if (!isValidDeviceId(deviceId)) {
        return json({ error: "A valid deviceId is required" }, 400);
      }
      try {
        const row = await env.DB.prepare(
          "SELECT player_id FROM experiments_whitelist WHERE player_id = ?"
        ).bind(deviceId).first();
        return json({ deviceId, whitelisted: !!row });
      } catch (e) {
        return json({ error: "Whitelist unavailable" }, 500);
      }
    }

    // POST /admin/experiments-whitelist — admin only. Replace the
    // experiments whitelist. Body: {deviceIds: [...]} of 32-hex
    // device IDs. REQUIRES admin key: header X-Admin-Key must equal
    // the FEEDBACK_ADMIN_KEY Worker secret, same as DELETE /feedback.
    if (request.method === "POST" && url.pathname === "/admin/experiments-whitelist") {
      const adminKey = env.FEEDBACK_ADMIN_KEY;
      if (!adminKey) {
        return json({ error: "Admin is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "Not authorized" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "Invalid JSON" }, 400);
      }
      const ids = body && body.deviceIds;
      // Strict 32-hex: the game's device IDs are 32 hex chars. (The
      // shared isValidDeviceId helper is deliberately lenient — it
      // also accepts old IP-hash fallbacks — so it must not be used
      // here, or junk IDs could land on the whitelist.)
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && /^[0-9a-f]{32}$/i.test(id.trim()))) {
        return json({ error: "DeviceIds must be an array of 32-hex device IDs" }, 400);
      }
      const clean = [...new Set(ids.map((id) => id.trim()))];
      try {
        // Replace atomically: one batch = one transaction, so a
        // reader never sees a half-written whitelist.
        await env.DB.batch([
          env.DB.prepare("DELETE FROM experiments_whitelist"),
          ...clean.map((id) =>
            env.DB.prepare(
              "INSERT OR IGNORE INTO experiments_whitelist (player_id) VALUES (?)"
            ).bind(id)
          ),
        ]);
        return json({ ok: true, count: clean.length });
      } catch (e) {
        return json({ error: "Could not save whitelist" }, 503);
      }
    }



    // --- Funnel analytics events ---
    if (request.method === "POST" && url.pathname === "/event") {
      const origin = request.headers.get("Origin");
      if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({error:"Origin not allowed"},403);
      const body = await request.json().catch(()=>null);
      if (!body || !FUNNEL_EVENTS.has(body.event) || !isValidDeviceId(body.deviceId)) return json({error:"Invalid event"},400);
      const mode = typeof body.mode === "string" && FUNNEL_MODES.has(body.mode) ? body.mode : "";
      const sessionId = typeof body.sessionId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(body.sessionId) ? body.sessionId : null;
      const value = typeof body.value === "number" && Number.isFinite(body.value) && body.value >= 0 && body.value <= 86400 ? body.value : null;
      let detail = null;
      if (["league_join","league_create","emoji_change"].includes(body.event)) detail = cleanEmoji(body.detail) || null;
      else if (body.event === "home_view" && ["finished_today","not_finished_today"].includes(body.detail)) detail = body.detail;
      else if (body.event === "home_exit" && ["past","flipPast","graph","bts","historyShare","rank","exp","funnel","league","play","finish","pagehide","hidden"].includes(body.detail)) detail = body.detail;
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const rlKey = "event:" + (await sha256Hex(ip)).slice(0,16);
      if (rateLimitExceeded(rlKey, 300, 3600000)) return json({error:"Rate limited"},429);
      try {
        await env.DB.prepare("INSERT INTO events (device_id,session_id,date,event,mode,value,detail,ts) VALUES (?,?,?,?,?,?,?,?)")
          .bind(body.deviceId.trim(), sessionId, todayStr(), body.event, mode, value, detail, Date.now()).run();
        rateLimitRecord(rlKey,3600000);
        return json({ok:true});
      } catch(e) { return json({error:"Event unavailable"},503); }
    }
    if (request.method === "GET" && url.pathname === "/admin/check") {
      const deviceId=(url.searchParams.get("deviceId")||"").trim();
      return json({admin: await isAdminDevice(env,deviceId)});
    }
    if (request.method === "GET" && url.pathname === "/admin/funnel") {
      const deviceId=(url.searchParams.get("deviceId")||"").trim();
      if (!(await isAdminDevice(env,deviceId))) return json({error:"Not authorized"},403);
      const today=todayStr();
      let days=parseInt(url.searchParams.get("days")||"1",10);
      if (![1,7,30].includes(days)) days=1;
      let end=today;
      if (url.searchParams.get("offset")==="1") end=addDaysStr(today,-1);
      const dateParam=(url.searchParams.get("date")||"").trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(dateParam) && dateParam<=today) end=dateParam;
      const start=addDaysStr(end,-(days-1));
      try {
        const {results} = await env.DB.prepare(
          "SELECT event, COUNT(*) AS count, COUNT(DISTINCT device_id) AS uniques, COUNT(DISTINCT COALESCE(session_id,'legacy:'||device_id||':'||date)) AS journeys FROM events WHERE date>=? AND date<=? GROUP BY event"
        ).bind(start,end).all();
        const events={};
        for (const name of FUNNEL_EVENTS) events[name]={count:0,uniques:0,journeys:0};
        for (const row of results||[]) if(events[row.event]) events[row.event]={count:num(row.count),uniques:num(row.uniques),journeys:num(row.journeys)};
        // Home outcomes + main funnel, linked by journey. Each Home
        // journey is counted once in the outcome breakdown, by
        // priority Normal > Flip > Practice > Tutorial > Started
        // nothing, so a tutorial-then-normal journey counts as
        // Normal and the outcomes sum to total Home journeys. The
        // Normal Daily funnel itself is sequential: a journey
        // reaches a stage only if it reached every earlier stage in
        // that same journey, so practice / tutorial / Flip starts
        // cannot inflate it and a normal start with no home_view is
        // excluded. Legacy rows without session_id keep the
        // per-device-per-day fallback journey key.
        const {results:normalFunnelRows}=await env.DB.prepare(
          "WITH journeys AS (" +
            "SELECT COALESCE(session_id,'legacy:'||device_id||':'||date) AS journey, " +
            "MAX(event='home_view') AS has_home, " +
            "MAX(event='play_start' AND mode='normal') AS has_start, " +
            "MAX(event='play_start' AND mode='flip') AS has_flip_start, " +
            "MAX(event='play_start' AND mode='practice') AS has_practice_start, " +
            "MAX(event='play_start' AND mode='tutorial') AS has_tutorial_start, " +
            "MAX(event='first_click' AND mode='normal') AS has_first, " +
            "MAX(event='second_click' AND mode='normal') AS has_second, " +
            "MAX(event='finish' AND mode='normal') AS has_finish " +
            "FROM events WHERE date>=? AND date<=? GROUP BY journey" +
          ") SELECT COALESCE(SUM(has_home),0) AS home_view, " +
          "COALESCE(SUM(has_home AND has_start),0) AS play_start, " +
          "COALESCE(SUM(has_home AND has_start AND has_first),0) AS first_click, " +
          "COALESCE(SUM(has_home AND has_start AND has_first AND has_second),0) AS second_click, " +
          "COALESCE(SUM(has_home AND has_start AND has_first AND has_second AND has_finish),0) AS finish, " +
          "COALESCE(SUM(has_home AND NOT has_start AND has_flip_start),0) AS outcome_flip, " +
          "COALESCE(SUM(has_home AND NOT has_start AND NOT has_flip_start AND has_practice_start),0) AS outcome_practice, " +
          "COALESCE(SUM(has_home AND NOT has_start AND NOT has_flip_start AND NOT has_practice_start AND has_tutorial_start),0) AS outcome_tutorial, " +
          "COALESCE(SUM(has_home AND NOT has_start AND NOT has_flip_start AND NOT has_practice_start AND NOT has_tutorial_start),0) AS outcome_nothing " +
          "FROM journeys"
        ).bind(start,end).all();
        const nf=(normalFunnelRows&&normalFunnelRows[0])||{};
        const normalFunnel={
          home_view:num(nf.home_view),
          play_start:num(nf.play_start),
          first_click:num(nf.first_click),
          second_click:num(nf.second_click),
          finish:num(nf.finish)
        };
        const homeOutcomes={
          total:normalFunnel.home_view,
          normal:normalFunnel.play_start,
          flip:num(nf.outcome_flip),
          practice:num(nf.outcome_practice),
          tutorial:num(nf.outcome_tutorial),
          nothing:num(nf.outcome_nothing)
        };
        homeOutcomes.startedSomething=homeOutcomes.total-homeOutcomes.nothing;
        // Started-nothing breakdown: the same Home journeys with no
        // play start in any mode, classified once by priority:
        // already finished today > checked rankings/league (incl.
        // joining) > dismissed a Home popup > new
        // player > returning quick exit (<=10s) > returning stayed
        // (>10s) > no exit recorded. Already-finished is inferred
        // for historical journeys from a same-day normal ranking
        // or an earlier same-day normal finish event, and from
        // 11 Dec also from the finished_today flag on home_view.
        // Popup/board/exit signals only exist from 11 Dec, so
        // earlier journeys fall through to new/returning/unknown.
        const {results:nothingRows}=await env.DB.prepare(
          "WITH first_home AS (" +
            "SELECT device_id, MIN(date) AS first_date FROM events WHERE event='home_view' GROUP BY device_id" +
          "), journeys AS (" +
            "SELECT COALESCE(e.session_id,'legacy:'||e.device_id||':'||e.date) AS journey, e.device_id AS device_id, " +
            "MIN(CASE WHEN e.event='home_view' THEN e.date END) AS home_date, " +
            "MIN(CASE WHEN e.event='home_view' THEN e.ts END) AS home_ts, " +
            "MAX(e.event='home_view') AS has_home, " +
            "MAX(e.event='play_start') AS has_any_start, " +
            "COALESCE(MAX(e.event='home_view' AND e.detail='finished_today'),0) AS flag_finished, " +
            "MAX(e.event IN ('ranking_view','league_board_view','league_join')) AS checked_league, " +
            "MAX(e.event IN ('sg_home_popup_dismissed','league_points_popup_dismissed')) AS dismissed_popup, " +
            "MIN(CASE WHEN e.event='home_exit' THEN e.value END) AS home_seconds " +
            "FROM events e WHERE e.date>=? AND e.date<=? GROUP BY journey, e.device_id" +
          "), idle AS (" +
            "SELECT j.*, fh.first_date AS first_date, " +
            "(j.flag_finished OR EXISTS (SELECT 1 FROM rankings r WHERE r.player_id=j.device_id AND r.date=j.home_date AND r.mode='normal' AND r.submitted_at<=j.home_ts) " +
            "OR EXISTS (SELECT 1 FROM events f WHERE f.device_id=j.device_id AND f.date=j.home_date AND f.event='finish' AND f.mode='normal' AND f.ts<=j.home_ts)) AS already_finished " +
            "FROM journeys j LEFT JOIN first_home fh ON fh.device_id=j.device_id " +
            "WHERE j.has_home AND NOT j.has_any_start" +
          ") SELECT COUNT(*) AS total, " +
          "COALESCE(SUM(already_finished),0) AS already_finished, " +
          "COALESCE(SUM(NOT already_finished AND checked_league),0) AS checked_rankings_league, " +
          "COALESCE(SUM(NOT already_finished AND NOT checked_league AND dismissed_popup),0) AS dismissed_popup, " +
          "COALESCE(SUM(NOT already_finished AND NOT checked_league AND NOT dismissed_popup AND first_date=home_date),0) AS new_player, " +
          "COALESCE(SUM(NOT already_finished AND NOT checked_league AND NOT dismissed_popup AND first_date<home_date AND (home_seconds IS NOT NULL) AND home_seconds<=10),0) AS returning_quick_exit, " +
          "COALESCE(SUM(NOT already_finished AND NOT checked_league AND NOT dismissed_popup AND first_date<home_date AND home_seconds>10),0) AS returning_stayed, " +
          "COALESCE(SUM(NOT already_finished AND NOT checked_league AND NOT dismissed_popup AND first_date<home_date AND (home_seconds IS NULL)),0) AS no_exit_recorded, " +
          "COALESCE(SUM(first_date=home_date),0) AS new_players, " +
          "COALESCE(SUM(first_date<home_date),0) AS returning_players, " +
          "COALESCE(SUM(home_seconds IS NOT NULL),0) AS exit_recorded, " +
          "COALESCE(SUM(home_seconds IS NOT NULL AND home_seconds<=10),0) AS quick_exits " +
          "FROM idle"
        ).bind(start,end).all();
        const nb=(nothingRows&&nothingRows[0])||{};
        const {results:nothingDurationRows}=await env.DB.prepare(
          "WITH journeys AS (" +
            "SELECT COALESCE(session_id,'legacy:'||device_id||':'||date) AS journey, " +
            "MAX(event='home_view') AS has_home, MAX(event='play_start') AS has_any_start, " +
            "MIN(CASE WHEN event='home_exit' THEN value END) AS home_seconds " +
            "FROM events WHERE date>=? AND date<=? GROUP BY journey" +
          ") SELECT home_seconds FROM journeys WHERE has_home AND NOT has_any_start AND home_seconds IS NOT NULL ORDER BY home_seconds"
        ).bind(start,end).all();
        const nothingDurations=(nothingDurationRows||[]).map(r=>Number(r.home_seconds)).filter(Number.isFinite);
        const medianHomeSeconds=nothingDurations.length?(nothingDurations.length%2?nothingDurations[(nothingDurations.length-1)/2]:(nothingDurations[nothingDurations.length/2-1]+nothingDurations[nothingDurations.length/2])/2):null;
        const startedNothing={
          total:num(nb.total),
          alreadyFinished:num(nb.already_finished),
          checkedRankingsLeague:num(nb.checked_rankings_league),
          dismissedPopup:num(nb.dismissed_popup),
          newPlayer:num(nb.new_player),
          returningQuickExit:num(nb.returning_quick_exit),
          returningStayed:num(nb.returning_stayed),
          noExitRecorded:num(nb.no_exit_recorded),
          newPlayers:num(nb.new_players),
          returningPlayers:num(nb.returning_players),
          exitRecorded:num(nb.exit_recorded),
          quickExits:num(nb.quick_exits),
          medianHomeSeconds
        };
        // Daily trend: same linked Normal Daily definition, grouped
        // by the journey's home-view date.
        const trendStart=addDaysStr(today,-6);
        const {results:trendRows}=await env.DB.prepare(
          "WITH journeys AS (" +
            "SELECT COALESCE(session_id,'legacy:'||device_id||':'||date) AS journey, " +
            "MIN(CASE WHEN event='home_view' THEN date END) AS home_date, " +
            "MAX(event='play_start' AND mode='normal') AS has_start, " +
            "MAX(event='first_click' AND mode='normal') AS has_first, " +
            "MAX(event='second_click' AND mode='normal') AS has_second, " +
            "MAX(event='finish' AND mode='normal') AS has_finish " +
            "FROM events WHERE date>=? AND date<=? GROUP BY journey" +
          ") SELECT home_date AS date, COUNT(*) AS home_view, " +
          "COALESCE(SUM(has_start),0) AS play_start, " +
          "COALESCE(SUM(has_start AND has_first),0) AS first_click, " +
          "COALESCE(SUM(has_start AND has_first AND has_second),0) AS second_click, " +
          "COALESCE(SUM(has_start AND has_first AND has_second AND has_finish),0) AS finish " +
          "FROM journeys WHERE home_date IS NOT NULL GROUP BY home_date ORDER BY home_date"
        ).bind(trendStart,today).all();
        const trend=[];
        for(let i=6;i>=0;i--){const date=addDaysStr(today,-i);trend.push({date,home_view:0,play_start:0,first_click:0,second_click:0,finish:0});}
        for(const row of trendRows||[]){const t=trend.find(x=>x.date===row.date);if(t){t.home_view=num(row.home_view);t.play_start=num(row.play_start);t.first_click=num(row.first_click);t.second_click=num(row.second_click);t.finish=num(row.finish);}}
        const {results:finishRows}=await env.DB.prepare(
          "SELECT value FROM events WHERE date>=? AND date<=? AND event='finish' AND mode='normal' AND value IS NOT NULL ORDER BY value"
        ).bind(start,end).all();
        const vals=(finishRows||[]).map(r=>Number(r.value)).filter(Number.isFinite);
        const medianFinishSeconds=vals.length?(vals.length%2?vals[(vals.length-1)/2]:(vals[vals.length/2-1]+vals[vals.length/2])/2):null;
        const {results:playerRows}=await env.DB.prepare(
          "SELECT COUNT(DISTINCT device_id) AS uniques FROM events WHERE date>=? AND date<=?"
        ).bind(start,end).all();
        const uniquePlayers=num(playerRows&&playerRows[0]&&playerRows[0].uniques);
        const {results:emojiRows}=await env.DB.prepare(
          "SELECT detail AS emoji, COUNT(*) AS count FROM events WHERE date>=? AND date<=? AND event IN ('league_join','league_create','emoji_change') AND detail IS NOT NULL GROUP BY detail ORDER BY count DESC, detail ASC LIMIT 10"
        ).bind(start,end).all();
        const topEmojis=(emojiRows||[]).filter(r=>SG_EMOJI_IDS.includes(r.emoji)).map(r=>({emoji:r.emoji,count:num(r.count)}));
        // Per-game metrics are Normal Daily only: denominator is
        // distinct normal play-start journeys in the range (whether
        // or not that journey recorded a home_view), numerator is
        // normal-mode hint/restart events. Normal share/ranking
        // journey counts ride along for the Also Happening cards so
        // their denominators can be normal finishers. Flip play rate
        // uses those same linked normal finishers as denominator;
        // numerator is finishers whose device recorded flip_play on
        // the same Singapore date, in any journey (starting Flip
        // mints a fresh journey, whether tapped on the finish screen
        // or later from Home), counted once per finisher.
        const {results:normalMetricRows}=await env.DB.prepare(
          "WITH journeys AS (" +
            "SELECT COALESCE(session_id,'legacy:'||device_id||':'||date) AS journey, " +
            "MIN(device_id) AS device_id, " +
            "MAX(CASE WHEN event='finish' AND mode='normal' THEN date END) AS finish_date, " +
            "MAX(event='home_view') AS has_home, " +
            "MAX(event='play_start' AND mode='normal') AS has_start, " +
            "MAX(event='first_click' AND mode='normal') AS has_first, " +
            "MAX(event='second_click' AND mode='normal') AS has_second, " +
            "MAX(event='finish' AND mode='normal') AS has_finish, " +
            "MAX(event='share_click' AND mode='normal') AS has_share, " +
            "MAX(event='ranking_view' AND mode='normal') AS has_ranking " +
            "FROM events WHERE date>=? AND date<=? GROUP BY journey" +
          "), totals AS (" +
            "SELECT COUNT(DISTINCT CASE WHEN event='play_start' AND mode='normal' THEN journey END) AS games, " +
            "COALESCE(SUM(event='hint_used' AND mode='normal'),0) AS total_hints, " +
            "COUNT(DISTINCT CASE WHEN event='hint_used' AND mode='normal' THEN journey END) AS hint_journeys, " +
            "COALESCE(SUM(event='restart' AND mode='normal'),0) AS total_restarts, " +
            "COUNT(DISTINCT CASE WHEN event='restart' AND mode='normal' THEN journey END) AS restart_journeys " +
            "FROM (SELECT event, mode, COALESCE(session_id,'legacy:'||device_id||':'||date) AS journey FROM events WHERE date>=? AND date<=?)" +
          ") SELECT totals.*, " +
          "COALESCE(SUM(has_home AND has_start AND has_first AND has_second AND has_finish AND has_share),0) AS share_journeys, " +
          "COALESCE(SUM(has_home AND has_start AND has_first AND has_second AND has_finish AND has_ranking),0) AS ranking_view_journeys, " +
          "COALESCE(SUM(has_home AND has_start AND has_first AND has_second AND has_finish AND EXISTS (SELECT 1 FROM events fp WHERE fp.device_id=journeys.device_id AND fp.date=journeys.finish_date AND fp.event='flip_play')),0) AS flip_play_finishers " +
          "FROM journeys, totals"
        ).bind(start,end,start,end).all();
        const nm=(normalMetricRows&&normalMetricRows[0])||{};
        const games=num(nm.games);
        const perGame={
          games,
          totalHints:num(nm.total_hints),
          hintJourneys:num(nm.hint_journeys),
          totalRestarts:num(nm.total_restarts),
          restartJourneys:num(nm.restart_journeys),
          shareJourneys:num(nm.share_journeys),
          rankingViewJourneys:num(nm.ranking_view_journeys),
          flipPlayFinishers:num(nm.flip_play_finishers),
          hintsPerGame:games?num(nm.total_hints)/games:0,
          restartsPerGame:games?num(nm.total_restarts)/games:0
        };
        // New-player tutorial cohort: "first tracked Home" is the
        // first recorded home_view since funnel tracking began (the
        // 10 Dec 2026 reset), which on its own misclassifies older
        // players as new. A device only counts as new here if it
        // also has no earlier counted play (daily_players), ranking
        // or league membership before that first tracked Home view.
        // Tutorial start/finish are matched back to those devices.
        const priorPlayerExprFor=(alias)=>
          "(EXISTS (SELECT 1 FROM daily_players dp WHERE dp.player_id="+alias+".device_id AND dp.date<"+alias+".first_date) " +
          "OR EXISTS (SELECT 1 FROM rankings rk WHERE rk.player_id="+alias+".device_id AND (rk.date<"+alias+".first_date OR rk.submitted_at<"+alias+".first_ts)) " +
          "OR EXISTS (SELECT 1 FROM league_members lm WHERE lm.player_id="+alias+".device_id AND (lm.joined_on<"+alias+".first_date OR lm.joined_at<"+alias+".first_ts)))";
        const priorPlayerExpr=priorPlayerExprFor("first_home");
        const {results:newPlayerRows}=await env.DB.prepare(
          "WITH first_home AS (" +
            "SELECT device_id, MIN(date) AS first_date, MIN(ts) AS first_ts FROM events WHERE event='home_view' GROUP BY device_id" +
          "), classified AS (" +
            "SELECT device_id, first_date, CASE WHEN " + priorPlayerExpr + " THEN 1 ELSE 0 END AS prior_player FROM first_home WHERE first_date>=? AND first_date<=?" +
          "), new_players AS (" +
            "SELECT device_id, first_date FROM classified WHERE prior_player=0" +
          ") SELECT (SELECT COUNT(*) FROM classified) AS first_tracked_home, " +
            "(SELECT COALESCE(SUM(prior_player),0) FROM classified) AS prior_players, " +
            "COUNT(*) AS new_players, " +
            "COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM events t WHERE t.device_id=new_players.device_id AND t.event='tutorial_start' AND t.date>=new_players.first_date AND t.date<=?) THEN 1 ELSE 0 END),0) AS tutorial_started, " +
            "COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM events t WHERE t.device_id=new_players.device_id AND t.event='tutorial_finish' AND t.date>=new_players.first_date AND t.date<=?) THEN 1 ELSE 0 END),0) AS tutorial_finished " +
          "FROM new_players"
        ).bind(start,end,end,end).all();
        const newPlayerRow=(newPlayerRows&&newPlayerRows[0])||{};
        const newPlayers=num(newPlayerRow.new_players);
        const newTutorialStarted=num(newPlayerRow.tutorial_started);
        const newTutorialFinished=num(newPlayerRow.tutorial_finished);
        const newPlayerTutorial={
          firstTrackedHome:num(newPlayerRow.first_tracked_home),
          priorPlayers:num(newPlayerRow.prior_players),
          newPlayers,
          tutorialStarted:newTutorialStarted,
          tutorialFinished:newTutorialFinished,
          startedPercent:newPlayers?newTutorialStarted/newPlayers*100:0,
          finishedPercent:newPlayers?newTutorialFinished/newPlayers*100:0
        };
        // Average plays by Singapore hour across the selected range:
        // distinct play_start journeys in each hour, all modes
        // (labelled as such in the admin page), divided by the
        // number of calendar days in the range.
        const {results:hourlyRows}=await env.DB.prepare(
          "SELECT CAST(strftime('%H', ts/1000, 'unixepoch', '+8 hours') AS INTEGER) AS hour, " +
          "COUNT(DISTINCT COALESCE(session_id,'legacy:'||device_id||':'||date)) AS plays " +
          "FROM events WHERE date>=? AND date<=? AND event='play_start' GROUP BY hour"
        ).bind(start,end).all();
        const hourlyPlays=Array.from({length:24},(_,hour)=>({hour,plays:0,averagePlays:0}));
        for (const row of hourlyRows||[]) {
          const hour=num(row.hour);
          if (hour>=0 && hour<24) {
            hourlyPlays[hour].plays=num(row.plays);
            hourlyPlays[hour].averagePlays=hourlyPlays[hour].plays/days;
          }
        }
        // Primary cohort retention: cohorts are grouped by first
        // tracked normal-daily START since the 10 Dec 2026 funnel
        // reset. Start (not finish) is the cohort event so players
        // who tried but did not finish are not silently dropped
        // (finish would be an activation/quality cohort, with
        // survivorship bias). The raw count is firstNormalStarts;
        // the denominator (newPlayers) excludes devices with
        // earlier counted play, a ranking or league membership
        // before that start, so older players first tracked after
        // the reset are not called new. D1/D3/D5/D7 headline retention
        // is exact-day started-normal-again; returned Home that day
        // is reported secondarily. The 10 Dec partial/reset cohort
        // shows counts only (percent null). Checkpoints falling
        // today are provisional (day unfinished).
        const cohortStart=addDaysStr(end,-13);
        const cohortCheckpoint=(days,event,mode)=>
          "COALESCE(SUM(CASE WHEN prior_player=0 AND EXISTS (SELECT 1 FROM events r WHERE r.device_id=classified.device_id AND r.event='"+event+"'" +
          (mode?" AND r.mode='"+mode+"'":"") +
          " AND r.date=date(classified.first_date,'+"+days+" day"+(days===1?"":"s")+"')) THEN 1 ELSE 0 END),0)";
        const {results:cohortRows}=await env.DB.prepare(
          "WITH first_start AS (" +
            "SELECT device_id, MIN(date) AS first_date, MIN(ts) AS first_ts FROM events WHERE event='play_start' AND mode='normal' GROUP BY device_id" +
          "), classified AS (" +
            "SELECT device_id, first_date, CASE WHEN " + priorPlayerExprFor("first_start") + " THEN 1 ELSE 0 END AS prior_player FROM first_start" +
          ") SELECT first_date AS cohort_date, COUNT(*) AS first_normal_starts, " +
            "COALESCE(SUM(prior_player),0) AS prior_players, " +
            "COALESCE(SUM(CASE WHEN prior_player=0 THEN 1 ELSE 0 END),0) AS new_players, " +
            cohortCheckpoint(1,"play_start","normal") + " AS d1_started_normal, " +
            cohortCheckpoint(1,"home_view") + " AS d1_returned_home, " +
            cohortCheckpoint(3,"play_start","normal") + " AS d3_started_normal, " +
            cohortCheckpoint(3,"home_view") + " AS d3_returned_home, " +
            cohortCheckpoint(5,"play_start","normal") + " AS d5_started_normal, " +
            cohortCheckpoint(5,"home_view") + " AS d5_returned_home, " +
            cohortCheckpoint(7,"play_start","normal") + " AS d7_started_normal, " +
            cohortCheckpoint(7,"home_view") + " AS d7_returned_home " +
          "FROM classified WHERE first_date>=? AND first_date<=? GROUP BY first_date ORDER BY first_date"
        ).bind(cohortStart,end).all();
        const cohortByDate={};
        for (const row of cohortRows||[]) cohortByDate[row.cohort_date]=row;
        const retentionCohorts=[];
        for (let d=cohortStart; d<=end; d=addDaysStr(d,1)) {
          const row=cohortByDate[d]||{};
          const firstNormalStarts=num(row.first_normal_starts);
          const cohortNew=num(row.new_players);
          if (!firstNormalStarts) continue;
          const partialReset=d==="2026-12-10";
          const pct=(due,count)=>due&&cohortNew&&!partialReset?count/cohortNew*100:null;
          const checkpoint=(days)=>{
            const startedNormal=num(row["d"+days+"_started_normal"]);
            const returnedHome=num(row["d"+days+"_returned_home"]);
            const due=addDaysStr(d,days)<=end;
            return {
              ["d"+days+"StartedNormal"]:startedNormal,
              ["d"+days+"ReturnedHome"]:returnedHome,
              ["d"+days+"Due"]:due,
              ["d"+days+"Provisional"]:addDaysStr(d,days)===today,
              ["d"+days+"Percent"]:pct(due,startedNormal),
              ["d"+days+"HomePercent"]:pct(due,returnedHome)
            };
          };
          retentionCohorts.push({
            date:d,
            partialReset,
            firstNormalStarts,
            priorPlayers:num(row.prior_players),
            newPlayers:cohortNew,
            ...checkpoint(1),
            ...checkpoint(3),
            ...checkpoint(5),
            ...checkpoint(7)
          });
        }
        return json({start,end,days,today,events,normalFunnel,homeOutcomes,startedNothing,trend,medianFinishSeconds,uniquePlayers,topEmojis,perGame,newPlayerTutorial,hourlyPlays,retentionCohorts});
      } catch(e) { return json({error:"Funnel unavailable"},503); }
    }

    // --- Leagues (normal daily only; Flip never counts) ----------------
    if (url.pathname.startsWith("/league/")) {
      const origin = request.headers.get("Origin");
      if (request.method === "POST" && origin && !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: "Origin not allowed" }, 403);
      }
      const today = todayStr();
      try {
        // POST /league/create {deviceId,name,nickname,durationDays}
        if (request.method === "POST" && url.pathname === "/league/create") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId)) return json({ error: "A valid deviceId is required" }, 400);
          const name = cleanLeagueName(body.name), nickname = cleanLeagueName(body.nickname), emoji = cleanEmoji(body.emoji);
          const problem = leagueNameProblem(name) || nicknameProblem(nickname) || (emoji===undefined ? "Choose an emoji from the list." : null);
          if (problem) return json({ error: problem }, 400);
          if (!LEAGUE_DURATIONS.includes(body.durationDays)) return json({ error: "DurationDays must be 7, 14 or 30" }, 400);
          const rl = await leagueRate(request, "league-create", 5);
          if (rl.exceeded) return json({ error: "Too many — please try again later" }, 429);
          const deviceId = body.deviceId.trim();
          if (await leagueExperimentalBlocked(env, deviceId)) return json({ error: "Leagues are in experimental testing" }, 403);
          const id = crypto.randomUUID(), inviteCode = randomCode();
          const starts = addDays(today, 1), ends = addDays(starts, body.durationDays - 1);
          await env.DB.batch([
            env.DB.prepare("INSERT INTO leagues (id,kind,name,invite_code,creator_id,duration_days,starts_on,ends_on,created_at,rematch_of) VALUES (?,'friends',?,?,?,?,?,?,?,NULL)")
              .bind(id, name, inviteCode, deviceId, body.durationDays, starts, ends, Date.now()),
            env.DB.prepare("INSERT INTO league_members (league_id,player_id,nickname,nickname_key,emoji,joined_on,joined_at) VALUES (?,?,?,?,?,?,?)")
              .bind(id, deviceId, nickname, nickname.toLowerCase(), emoji, today, Date.now()),
          ]);
          rateLimitRecord(rl.key, 3600000);
          const league = await getLeague(env, id);
          return json({ ok: true, league: {...leaguePublic(league, today, 1), myNickname: nickname, myEmoji: emoji}, inviteCode,
            inviteUrl: "https://canlinkmeh.fyi/join/" + inviteCode });
        }
        // GET /league/invite?code=&deviceId= — preview; joined flags
        // whether this device is already a member (no other member data).
        if (request.method === "GET" && url.pathname === "/league/invite") {
          const code = (url.searchParams.get("code") || "").trim().toUpperCase();
          if (!/^[A-Z2-9]{16}$/.test(code)) return json({ error: "Invalid invite code" }, 400);
          const league = await env.DB.prepare("SELECT * FROM leagues WHERE invite_code=? AND kind='friends'").bind(code).first();
          if (!league) return json({ error: "League not found" }, 404);
          const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM league_members WHERE league_id=?").bind(league.id).first();
          const deviceId = (url.searchParams.get("deviceId") || "").trim();
          let joined = false;
          if (isValidDeviceId(deviceId)) joined = !!(await getMember(env, league.id, deviceId));
          return json({ league: leaguePublic(league, today, num(row && row.c)), joined });
        }
        // POST /league/join {deviceId,code,nickname}
        if (request.method === "POST" && url.pathname === "/league/join") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId)) return json({ error: "A valid deviceId is required" }, 400);
          const nickname = cleanLeagueName(body.nickname), emoji = cleanEmoji(body.emoji);
          const problem = nicknameProblem(nickname) || (emoji===undefined ? "Choose an emoji from the list." : null);
          if (problem) return json({ error: problem }, 400);
          const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
          const league = await env.DB.prepare("SELECT * FROM leagues WHERE invite_code=? AND kind='friends'").bind(code).first();
          if (!league) return json({ error: "League not found" }, 404);
          if (today > league.ends_on) return json({ error: "That league has finished" }, 400);
          const rl = await leagueRate(request, "league-join", 10);
          if (rl.exceeded) return json({ error: "Too many — please try again later" }, 429);
          const deviceId = body.deviceId.trim();
          const existing = await getMember(env, league.id, deviceId);
          if (existing) return json({ ok: true, alreadyMember: true, league: await leagueSummary(env, league, deviceId, today) });
          try {
            await env.DB.prepare("INSERT INTO league_members (league_id,player_id,nickname,nickname_key,emoji,joined_on,joined_at) VALUES (?,?,?,?,?,?,?)")
              .bind(league.id, deviceId, nickname, nickname.toLowerCase(), emoji, today, Date.now()).run();
          } catch (e) {
            return json({ error: "That nickname is taken in this league." }, 409);
          }
          rateLimitRecord(rl.key, 3600000);
          return json({ ok: true, league: await leagueSummary(env, league, deviceId, today) });
        }
        // GET /league/singapore?deviceId= — current public round.
        // homeJoinPromptEligible is true for every non-member:
        // the Home join popup shows until they join (no allowlist,
        // no finished-today requirement).
        if (request.method === "GET" && url.pathname === "/league/singapore") {
          const league = await ensureSingaporeLeague(env, today);
          const deviceId = (url.searchParams.get("deviceId") || "").trim();
          const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM league_members WHERE league_id=?").bind(league.id).first();
          let joined = false, homeJoinPromptEligible = false;
          if (isValidDeviceId(deviceId)) {
            joined = !!(await getMember(env, league.id, deviceId));
            homeJoinPromptEligible = !joined;
          }
          return json({ league: leaguePublic(league, today, num(row && row.c)), joined, homeJoinPromptEligible });
        }
        // POST /league/singapore/join {deviceId,nickname}
        if (request.method === "POST" && url.pathname === "/league/singapore/join") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId)) return json({ error: "A valid deviceId is required" }, 400);
          const nickname = cleanLeagueName(body.nickname), emoji = cleanEmoji(body.emoji);
          const problem = nicknameProblem(nickname) || (emoji===undefined ? "Choose an emoji from the list." : null);
          if (problem) return json({ error: problem }, 400);
          const rl = await leagueRate(request, "league-join", 10);
          if (rl.exceeded) return json({ error: "Too many — please try again later" }, 429);
          const league = await ensureSingaporeLeague(env, today);
          const deviceId = body.deviceId.trim();
          if (await leagueExperimentalBlocked(env, deviceId)) return json({ error: "Leagues are in experimental testing" }, 403);
          if (await getMember(env, league.id, deviceId)) {
            return json({ ok: true, alreadyMember: true, league: await leagueSummary(env, league, deviceId, today) });
          }
          try {
            await env.DB.prepare("INSERT INTO league_members (league_id,player_id,nickname,nickname_key,emoji,joined_on,joined_at) VALUES (?,?,?,?,?,?,?)")
              .bind(league.id, deviceId, nickname, nickname.toLowerCase(), emoji, today, Date.now()).run();
          } catch (e) {
            return json({ error: "That nickname is taken in this league." }, 409);
          }
          rateLimitRecord(rl.key, 3600000);
          return json({ ok: true, league: await leagueSummary(env, league, deviceId, today) });
        }
        // GET /league/mine?deviceId= — all leagues + homeLeagues
        // (max 2 total: Singapore League pinned first, plus 1 friends
        // league active/upcoming ending soonest; the pinned join card
        // occupies the Singapore slot for non-members).
        if (request.method === "GET" && url.pathname === "/league/mine") {
          const deviceId = (url.searchParams.get("deviceId") || "").trim();
          if (!isValidDeviceId(deviceId)) return json({ error: "A valid deviceId is required" }, 400);
          await ensureSingaporeLeague(env, today);
          const { results } = await env.DB.prepare(
            "SELECT l.* FROM leagues l JOIN league_members m ON m.league_id=l.id WHERE m.player_id=?"
          ).bind(deviceId).all();
          const summaries = [];
          for (const league of results || []) summaries.push(await leagueSummary(env, league, deviceId, today));
          const order = { active: 0, upcoming: 1, finished: 2 };
          summaries.sort((a, b) => order[a.status] - order[b.status] ||
            (a.status === "finished" ? b.endsOn.localeCompare(a.endsOn) : a.endsOn.localeCompare(b.endsOn)));
          const sgHome = summaries.filter(s => s.kind === "singapore" && s.status !== "finished").slice(0, 1);
          const friendsHome = summaries.filter(s => s.kind !== "singapore" && s.status !== "finished").slice(0, 1);
          const homeLeagues = sgHome.concat(friendsHome);
          return json({ leagues: summaries, homeLeagues });
        }
        // POST /league/today-unlock {deviceId} — records an official
        // give-up for today so the server-side Today lock can unlock
        // for this player (a ranked entry unlocks by itself). Same
        // trust model as rankings: deviceId is the identity.
        if (request.method === "POST" && url.pathname === "/league/today-unlock") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId)) {
            return json({ error: "A valid deviceId is required" }, 400);
          }
          await env.DB.prepare(
            "INSERT OR IGNORE INTO today_unlocks (date, player_id, unlocked_at) VALUES (?, ?, ?)"
          ).bind(today, body.deviceId.trim(), Date.now()).run();
          return json({ ok: true, date: today });
        }
        // POST /league/route-share-pref {deviceId, sharing, route?, date?,
        // routeCompareExperimental?} — remembered share preference.
        // sharing:false deletes every shared route for the player and
        // blocks future sharing until turned back on. sharing:true
        // with a route stores today's route (finish-screen toggle
        // turned on after the score was submitted).
        if (request.method === "POST" && url.pathname === "/league/route-share-pref") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId) || typeof body.sharing !== "boolean") {
            return json({ error: "deviceId and sharing are required" }, 400);
          }
          const deviceId = body.deviceId.trim();
          await env.DB.prepare(
            "INSERT INTO route_share_prefs (player_id, sharing, updated_at) VALUES (?, ?, ?) " +
            "ON CONFLICT(player_id) DO UPDATE SET sharing=excluded.sharing, updated_at=excluded.updated_at"
          ).bind(deviceId, body.sharing ? 1 : 0, Date.now()).run();
          if (!body.sharing) {
            await env.DB.prepare("DELETE FROM shared_routes WHERE player_id=?").bind(deviceId).run();
            return json({ ok: true, sharing: false, routeStored: false });
          }
          let routeStored = false;
          if (body.route) {
            const entry = await getRankEntry(env, today, "normal", deviceId);
            if (entry) {
              routeStored = await maybeStoreSharedRoute(
                env, deviceId, today, entry.clicks, body.route,
                body.routeCompareExperimental === true);
            }
          }
          return json({ ok: true, sharing: true, routeStored });
        }
        // GET /league/board?id=&deviceId= — members only. Overall is
        // frozen through yesterday (today excluded); Today tab is
        // provisional. Overall rows carry pointsBeforeYesterday /
        // yesterdayPoints / rankBeforeYesterday so the client can
        // animate yesterday's frozen points being added, every
        // Overall visit that day. Movement is rank change caused
        // by yesterday (before-yesterday rank minus overall rank).
        // NEW is only for members who joined today (or before any
        // completed day exists); joining yesterday — including on
        // the league's first day — shows flat (—) once that day
        // has frozen, since there is no prior rank to move from.
        if (request.method === "GET" && url.pathname === "/league/board") {
          const id = url.searchParams.get("id") || "";
          const deviceId = (url.searchParams.get("deviceId") || "").trim();
          if (!isValidDeviceId(deviceId)) return json({ error: "A valid deviceId is required" }, 400);
          const league = await getLeague(env, id);
          if (!league) return json({ error: "League not found" }, 404);
          if (!(await getMember(env, id, deviceId))) return json({ error: "Join this league to see its board" }, 403);
          const current = await leagueStandings(env, league, today, today);
          const yesterday = addDays(today, -1);
          const frozenThrough = leagueFrozenThrough(league, today);
          const frozen = standingsFromDaily(current.members, current.daily, frozenThrough, today, current.flipBonusByDate);
          const hasCompletedDay = leagueStatus(league, today) === "active" && yesterday >= league.starts_on;
          const before = hasCompletedDay
            ? standingsFromDaily(current.members, current.daily, addDays(yesterday, -1), today, current.flipBonusByDate) : null;
          const beforeById = new Map(before ? before.map(s => [s.playerId, s]) : []);
          const overall = frozen.map(s => {
            const b = beforeById.get(s.playerId);
            return {
              rank: s.rank, nickname: s.nickname, emoji: s.emoji, points: s.points, flipBonus: s.flipBonus||0, wins: s.wins, podiums: s.podiums,
              daysPlayed: s.daysPlayed, isMe: s.playerId === deviceId,
              pointsBeforeYesterday: b ? b.points : s.points,
              yesterdayPoints: b ? s.points - b.points : 0,
              rankBeforeYesterday: b ? b.rank : s.rank,
              movement: s.joinedOn > yesterday || !before ? "new"
                : (s.joinedOn === yesterday || yesterday === league.starts_on) ? 0
                : b.rank - s.rank,
            };
          });
          const todayDaily = current.daily[today] || [];
          /* Server-side Today lock: until the viewer has a ranked
             Normal entry today or a recorded official give-up, the
             API withholds today's scores, routes and snippets and
             returns only the finished count. Overall (frozen through
             yesterday) is unchanged. */
          const status = leagueStatus(league, today);
          const unlocked = status !== "active" || await viewerUnlockedToday(env, deviceId, today);
          const summary = await leagueSummary(env, league, deviceId, today);
          if (!unlocked) {
            return json({ league: summary, overall, overallThrough: frozenThrough,
              yesterdayPointsDate: hasCompletedDay ? yesterday : null,
              today: { date: today, provisional: today <= league.ends_on, locked: true,
                finishedCount: todayDaily.length, entries: [], notPlayed: [] } });
          }
          const wantRoutes = !ROUTE_COMPARE_DISABLED &&
            url.searchParams.get("routeCompare") === "1" &&
            (routeComparePromoted(today) || url.searchParams.get("routeCompareExperimental") === "1");
          let routeByPlayer = new Map();
          if (wantRoutes && todayDaily.length) {
            try {
              const { results: routeRows } = await env.DB.prepare(
                "SELECT player_id, route_json FROM shared_routes WHERE date=? AND mode='normal'"
              ).bind(today).all();
              for (const rr of routeRows || []) {
                try {
                  const parsed = JSON.parse(rr.route_json);
                  // Hide any already-stored wrong-puzzle route
                  // (cross-midnight finish) instead of offering
                  // Compare against another day's puzzle.
                  if (routeMatchesPuzzleDate(parsed, today)) routeByPlayer.set(rr.player_id, parsed);
                } catch (e) { /* skip bad row */ }
              }
            } catch (e) { routeByPlayer = new Map(); }
          }
          /* Flip bonus on Today: from promotion date the +1 is
             real, but the displayed Today points stay Normal-only
             (Andrew: show +4 with the badge beside it; totalPoints
             carries the sum for aria, Overall includes the bonus).
             Before promotion it is a shadow preview
             only when the viewer opted into the experiment AND is
             whitelisted — points stay unchanged and other viewers
             see the plain board. Locked viewers never reach here. */
          let flipToday = new Set((current.flipBonusByDate || {})[today] || []);
          let flipPreview = false;
          if (!FLIP_BONUS_DISABLED && !flipBonusPromoted(today) &&
              url.searchParams.get("flipBonusExperimental") === "1") {
            const wl = await env.DB.prepare(
              "SELECT player_id FROM experiments_whitelist WHERE player_id=?"
            ).bind(deviceId).first().catch(() => null);
            if (wl) {
              flipPreview = true;
              const { results: flipRows } = await env.DB.prepare(
                "SELECT r.player_id FROM rankings r JOIN league_members m ON m.league_id=? AND m.player_id=r.player_id " +
                "WHERE r.mode='flip' AND r.date=? AND r.date>=m.joined_on"
              ).bind(league.id, today).all();
              flipToday = new Set((flipRows || []).map(r => r.player_id));
            }
          }
          const todayRows = todayDaily.map(d => {
            const m = current.standings.find(s => s.playerId === d.playerId);
            const fb = (!FLIP_BONUS_DISABLED && flipToday.has(d.playerId) &&
              (flipBonusPromoted(today) || flipPreview)) ? 1 : 0;
            const row = { rank: d.rank, nickname: m ? m.nickname : "", emoji: m ? m.emoji : null,
              points: d.points, normalPoints: d.points, flipBonus: fb, totalPoints: flipPreview ? d.points : d.points + fb,
              clicks: d.clicks, hints: d.hints, timeSeconds: d.timeSeconds, isMe: d.playerId === deviceId };
            if (flipPreview && fb) row.flipBonusPreview = true;
            if (wantRoutes) {
              const route = routeByPlayer.get(d.playerId) || null;
              row.hasRoute = !!route;
              if (route) row.route = route;
            }
            return row;
          });
          const playedIds = new Set(todayDaily.map(d => d.playerId));
          const notPlayed = frozen.filter(s => !playedIds.has(s.playerId)).map(s => ({nickname:s.nickname,emoji:s.emoji}));
          return json({ league: summary, overall, overallThrough: frozenThrough,
            yesterdayPointsDate: hasCompletedDay ? yesterday : null,
            today: { date: today, provisional: today <= league.ends_on, locked: false,
              finishedCount: todayRows.length, entries: todayRows, notPlayed } });
        }
        // POST /league/emoji {deviceId,id,emoji} — members only,
        // per-league emoji change; nickname stays locked and a
        // finished league is frozen.
        if (request.method === "POST" && url.pathname === "/league/emoji") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId) || typeof body.id !== "string") {
            return json({ error: "DeviceId and id are required" }, 400);
          }
          const emoji = cleanEmoji(body.emoji);
          if (!emoji) return json({ error: "Choose an emoji from the list." }, 400);
          const deviceId = body.deviceId.trim();
          const league = await getLeague(env, body.id);
          if (!league) return json({ error: "League not found" }, 404);
          if (!(await getMember(env, league.id, deviceId))) {
            return json({ error: "You are not in this league" }, 403);
          }
          if (today > league.ends_on) return json({ error: "That league has finished" }, 400);
          await env.DB.prepare("UPDATE league_members SET emoji=? WHERE league_id=? AND player_id=?")
            .bind(emoji, league.id, deviceId).run();
          return json({ ok: true, emoji, league: await leagueSummary(env, league, deviceId, today) });
        }
        // POST /league/leave {deviceId,id} — members only. Deletes
        // the membership (and that player's frozen points, so a
        // rejoin starts clean); the league itself remains, including
        // when its creator leaves. Singapore League can be left too.
        if (request.method === "POST" && url.pathname === "/league/leave") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId) || typeof body.id !== "string") {
            return json({ error: "DeviceId and id are required" }, 400);
          }
          const deviceId = body.deviceId.trim();
          const league = await getLeague(env, body.id);
          if (!league) return json({ error: "League not found" }, 404);
          if (!(await getMember(env, league.id, deviceId))) {
            return json({ error: "You are not in this league" }, 403);
          }
          await env.DB.batch([
            env.DB.prepare("DELETE FROM league_members WHERE league_id=? AND player_id=?")
              .bind(league.id, deviceId),
            env.DB.prepare("DELETE FROM league_daily_points WHERE league_id=? AND player_id=?")
              .bind(league.id, deviceId),
          ]);
          return json({ ok: true, left: league.id });
        }
        // POST /league/rematch {deviceId,id} — creator only, finished
        // only, same name/duration/members, starts tomorrow, points 0.
        if (request.method === "POST" && url.pathname === "/league/rematch") {
          const body = await request.json().catch(() => null);
          if (!body || !isValidDeviceId(body.deviceId) || typeof body.id !== "string") {
            return json({ error: "DeviceId and id are required" }, 400);
          }
          const league = await getLeague(env, body.id);
          if (!league || league.kind !== "friends") return json({ error: "League not found" }, 404);
          if (league.creator_id !== body.deviceId.trim()) return json({ error: "Only the league creator can start a rematch" }, 403);
          if (today <= league.ends_on) return json({ error: "That league has not finished yet" }, 400);
          const existing = await env.DB.prepare("SELECT * FROM leagues WHERE rematch_of=?").bind(league.id).first();
          if (existing) return json({ ok: true, alreadyRematched: true, league: await leagueSummary(env, existing, body.deviceId.trim(), today), inviteCode: existing.invite_code });
          const { results: members } = await env.DB.prepare("SELECT * FROM league_members WHERE league_id=?").bind(league.id).all();
          const id = crypto.randomUUID(), inviteCode = randomCode();
          const starts = addDays(today, 1), ends = addDays(starts, league.duration_days - 1);
          await env.DB.batch([
            env.DB.prepare("INSERT INTO leagues (id,kind,name,invite_code,creator_id,duration_days,starts_on,ends_on,created_at,rematch_of) VALUES (?,'friends',?,?,?,?,?,?,?,?)")
              .bind(id, league.name, inviteCode, league.creator_id, league.duration_days, starts, ends, Date.now(), league.id),
            ...(members || []).map(m => env.DB.prepare(
              "INSERT INTO league_members (league_id,player_id,nickname,nickname_key,emoji,joined_on,joined_at) VALUES (?,?,?,?,?,?,?)"
            ).bind(id, m.player_id, m.nickname, m.nickname_key, m.emoji||null, today, Date.now())),
          ]);
          const created = await getLeague(env, id);
          return json({ ok: true, league: await leagueSummary(env, created, body.deviceId.trim(), today), inviteCode,
            inviteUrl: "https://canlinkmeh.fyi/join/" + inviteCode });
        }
        return json({ error: "Not found" }, 404);
      } catch (e) {
        return json({ error: "Leagues unavailable" }, 500);
      }
    }

    return json({ error: "Not found — use GET /stats or POST /play" }, 404);
  },

};
