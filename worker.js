// ============================================================================
// CanLinkMeh counter — Cloudflare Worker + KV (free tier)
// -----------------------------------------------------------------------------
// WHAT IT DOES
//   A tiny public counter for the CanLinkMeh game (https://canlinkmeh.fyi/).
//   - POST /play   — record one play (daily or tutorial). Increments
//                     total plays, today's plays, and today's unique visitors.
//   - GET  /stats  — read the public totals as JSON. No auth needed to read.
//   - POST /feedback — submit player feedback (rating 1–5, message,
//                     optional name). Server-side validation: profanity,
//                     empty/too-short, link-only/spam, gibberish.
//                     Rate-limited: max 3 per IP per hour.
//   - GET  /feedback — public list, newest first, with average rating
//                     and 5★–1★ counts. No auth needed to read.
//   - POST /rank — submit one anonymous score for TODAY's daily puzzle
//                     (Singapore date). Body: {date, deviceId, clicks,
//                     hints, timeSeconds}. One entry per device ID per
//                     date — a second submission never overwrites the
//                     first. Returns the player's rank, the day's total
//                     and the top 10. Rank order: combined score
//                     (clicks + hints, lowest wins), then fewest
//                     clicks, then fastest time. Rate-limited:
//                     max 5 per IP per hour. No names, no IPs stored
//                     with the score — the IP is only hashed for the
//                     rate limit, as with feedback.
//                     Optional mode: body {mode: "flip"} (or
//                     ?mode=flip) submits to the separate flip board
//                     for that date instead of the normal board; the
//                     same device may hold one entry on each board.
//                     mode absent or "normal" is the normal board,
//                     exactly as before. Any other mode is a 400 —
//                     it never falls back to the normal board. Every
//                     /rank response echoes mode: "normal" | "flip"
//                     (including each days[] entry), so the game can
//                     tell a Worker without flip support (which would
//                     ignore mode=flip and answer with no mode field)
//                     from one that honoured it.
//   - GET  /rank?date=YYYY-MM-DD[&deviceId=...] — the top 10 for one
//                     day, plus that device's rank when deviceId is
//                     given. Boards start 2026-12-04 (the first ranked
//                     day); 30 Nov–3 Dec have no boards. A day's board
//                     freezes at end of day (SGT): submissions are
//                     accepted only for the current Singapore date.
//                     Add &mode=flip for that day's flip board.
//   - GET  /rank?deviceId=...&dates=d1,d2,... — Screen 20: one call
//                     for a whole history page (up to 5 dates).
//                     Returns {deviceId, days: [{date, rank, total}]}
//                     — rank + total only, no top 10s, and only for
//                     the dates where this device has an entry.
//                     Dates before launch or in the future are
//                     skipped; an empty days list is a 200, not an
//                     error. Add &mode=flip for flip-board ranks.
//   - GET  /admin/rank-device?date=YYYY-MM-DD&rank=N[&mode=flip] — admin only.
//                     Look up the device ID behind one rank on one
//                     day's board (e.g. find your own device ID from
//                     your rank). REQUIRES admin key: header
//                     X-Admin-Key must equal the FEEDBACK_ADMIN_KEY
//                     secret, same as DELETE /feedback. date defaults
//                     to today (SGT); rank is 1-based and required.
//                     Returns {date, rank, total, deviceId, clicks,
//                     hints, timeSeconds}. This de-anonymises that
//                     one board position, so keep the key secret and
//                     never call this from the game.
//   - DELETE /admin/rank?date=YYYY-MM-DD&(rank=N|deviceId=...)[&mode=flip]
//                     — admin only. Delete ONE ranking entry: the
//                     entry at that rank, or that device's entry
//                     (if both are given they must match). REQUIRES
//                     admin key, same as DELETE /feedback. date
//                     defaults to today (SGT). Returns {ok, date,
//                     mode, rank, total, clicks, hints,
//                     timeSeconds} with total after deletion; the
//                     device ID is never echoed. Only that board
//                     entry is removed — the experiments whitelist
//                     and the other mode's board are untouched.
//   - GET  /experiments?deviceId=... — is this device whitelisted
//                     for experimental features? Reads the KV key
//                     "experiments:whitelist" (a JSON array of device
//                     IDs; missing key means nobody). Returns
//                     {deviceId, whitelisted}. Public read — it only
//                     answers about the one device ID asked, never
//                     the whole list.
//   - POST /admin/experiments-whitelist — admin only. Replace the
//                     experiments whitelist. Body: {deviceIds: [...]}
//                     (32-hex device IDs). REQUIRES admin key, same
//                     as DELETE /feedback. Returns {ok, count}.
//   - DELETE /feedback?id=<id> — delete one feedback entry. REQUIRES
//                     admin key: header X-Admin-Key must equal the
//                     FEEDBACK_ADMIN_KEY secret set in the Worker
//                     (Settings → Variables and Secrets). Without that
//                     secret set, deletes are refused (503). Anyone
//                     without the key cannot delete anything — the
//                     public game never calls this endpoint.
//
//   Unique visitors are APPROXIMATE: the visitor's IP is SHA-256 hashed
//   together with the current date (Asia/Singapore) and only the hash is stored — raw
//   IPs are never stored. Each hash is counted once per day. Shared Wi-Fi,
//   VPNs and carrier NAT will under-count; one person on two networks in a
//   day will over-count. Good enough for a fun side project.
//
//   There is NO public reset/delete endpoint on purpose: nothing public
//   can wipe the counts. The only deletes are the admin-key ones above
//   (one feedback entry, one ranking entry). To reset counts, delete
//   the keys in the Cloudflare dashboard (Workers & Pages -> KV ->
//   your namespace) or via wrangler.
//
// HOW TO DEPLOY (dashboard, no command line needed)
//   1. Log in to https://dash.cloudflare.com/ -> Workers & Pages (left menu)
//      -> "Create" -> "Create Worker". Name it e.g. `canlinkmeh-counter`.
//      Click "Deploy", then "Edit code".
//   2. Delete the starter code and paste this whole file in. Click "Deploy".
//   3. Create the KV namespace: in the same Worker, go to Settings ->
//      Variables and Secrets -> "Add" -> KV namespace binding.
//      - Variable name: COUNTERS
//      - KV namespace: "Create new namespace", name it `canlinkmeh-counters`
//        (or pick an existing one). Click "Add binding", then "Deploy"
//        again so the binding takes effect.
//      (Dashboard path may vary slightly; the binding variable MUST be
//      named COUNTERS, matching the code below.)
//   4. Copy the Worker URL shown at the top of the Worker page, e.g.
//        https://canlinkmeh-counter.<your-subdomain>.workers.dev
//      Paste that URL into the game as WORKER_URL (see the game code:
//      search for WORKER_URL near the top of the script). Do NOT leave the
//      placeholder URL in place — the game hides the stats line until a
//      real URL is set.
//   5. Test it:
//        curl https://canlinkmeh-counter.<your-subdomain>.workers.dev/stats
//        curl -X POST https://canlinkmeh-counter.<your-subdomain>.workers.dev/play \
//          -H 'Content-Type: application/json' -H 'Origin: https://canlinkmeh.fyi' \
//          -d '{"kind":"daily"}'
//      The first call returns all zeros; after the POST, totalPlays is 1.
//      Counts start at ZERO on deploy — there is no backfill of past plays.
//
// FREE-TIER LIMITS (checked 30 Nov 2026, developers.cloudflare.com)
//   - Workers: 100,000 requests/day.
//   - KV: 100,000 reads/day, 1,000 writes/day (resets 00:00 UTC), 1 GB
//     storage. Writes to the SAME key are limited to 1 per second.
//   - Each play costs ~3 KV writes (total + today + rate-limit key), plus
//     1 more the first time a visitor is seen that day, plus 1 more the
//     first time ever. So the free tier comfortably covers roughly
//     200-300 plays/day. Past that, POST /play starts failing with 429/500
//     and the game silently stops counting (it never breaks the game).
//     Unique visitors are deduped by the game's fixed device ID since
//     3 Dec 2026 (stored totalUnique, 143, stays the baseline); calls
//     without a deviceId fall back to the IP hash as before.
//     If the game ever goes viral, upgrade to Workers Paid ($5/month,
//     10M reads / 1M writes included) or move the counter to a Durable
//     Object, which is designed for exact counters. No code change in the
//     game is needed — only the Worker.
//   - Rankings (POST/GET /rank, from 4 Dec 2026): one KV write per new
//     score plus one rate-limit write; each POST/GET lists and reads
//     that day's rank: keys (up to a few hundred reads on a busy day),
//     so a popular day costs noticeably more KV reads than /stats.
//     Duplicate submissions cost reads only — no write, no overwrite.
//   - KV is eventually consistent and this counter is read-modify-write,
//     so two plays landing in the same second can occasionally lose one
//     count, and the GET totals can lag the true value by up to ~60s.
//     Treat the displayed numbers as approximate, not audited.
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
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return "rating must be 1–5 stars";
  if (typeof message !== "string") return "message is required";
  const msg = message.trim();
  if (msg.length < 3) return "message is too short — tell us a little more";
  if (msg.length > 500) return "message is too long — keep it under 500 characters";
  if (containsProfanity(msg)) return "let's keep it friendly — please reword that";
  const links = (msg.match(/https?:\/\/|www\.|\.com|\.sg|\.net|\.org/g) || []).length;
  if (links >= 2 || (links >= 1 && msg.replace(/https?:\/\/\S+|www\.\S+/g, "").trim().length < 10)) {
    return "that looks like a link, not feedback — tell us what you think of the game";
  }
  // Keyboard-mash gibberish: one character repeated, or almost no vowels.
  if (/(.)\1{5,}/.test(msg)) return "that doesn't look like feedback — tell us what you think";
  const letters = msg.replace(/[^a-zA-Z]/g, "");
  if (letters.length >= 12 && !/[aeiouAEIOU]/.test(letters)) return "that doesn't look like feedback — tell us what you think";
  if (name !== undefined && name !== null && typeof name === "string" && name.trim().length > 50) {
    return "name is too long — keep it under 50 characters";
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

// --- Anonymous daily rankings ------------------------------------------
// One entry per device ID per date per mode, stored as
//   rank:<date>:<deviceId>       = {clicks, hints, timeSeconds, submittedAt}
//   rank:flip:<date>:<deviceId>  = same shape, for the flip board
// The flip prefix can never collide with a normal board: normal keys
// have a date (starting with a digit) where flip keys have "flip", so
// listing one board's prefix never returns the other board's entries.
// No names, no IPs: the IP is only SHA-256 hashed for the rate limit
// (as with feedback) and never stored with the score. Boards are
// per-day and freeze at end of day (SGT) — submissions are accepted
// only for the current Singapore date. Rankings launch at midnight
// at the start of 4 Dec 2026 SGT; 30 Nov–3 Dec have no boards.
const RANK_LAUNCH_DATE = "2026-12-04";
const RANK_MAX_CLICKS = 20;
const RANK_MAX_TIME_SECONDS = 86400; // 24h — anything longer is nonsense
const RANK_MIN_TIME_1_CLICK_SECONDS = 5; // a 1-click solve faster than this is impossible
const RANK_MAX_SUBMITS_PER_IP_PER_HOUR = 5;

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

// KV key prefix for one date's board in one mode. Normal keeps the
// original "rank:<date>:" prefix exactly; flip inserts "flip:" so
// the two boards' keys never share a listing prefix.
function rankKeyPrefix(date, mode) {
  return mode === "flip" ? "rank:flip:" + date + ":" : "rank:" + date + ":";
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
// characters that could smuggle path/KV trickery.
function isValidDeviceId(id) {
  return (
    typeof id === "string" &&
    id.trim().length >= 6 &&
    id.trim().length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9\-_.]*$/.test(id.trim())
  );
}

// Validate a POST /rank body. Returns an error string, or null if OK.
// Trust-based beyond this: there is no route proof, so a plausible
// score is accepted at face value.
function rankProblem(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return "a JSON object {date, deviceId, clicks, hints, timeSeconds} is required";
  }
  if (parseRankMode(body.mode) === null) {
    return "mode must be 'normal' or 'flip'";
  }
  if (!isRealDateStr(body.date)) {
    return "date must be a real date in YYYY-MM-DD form";
  }
  if (body.date < RANK_LAUNCH_DATE) {
    return "rankings start 4 Dec 2026 — there is no board before then";
  }
  const today = todayStr();
  if (body.date > today) {
    return "date is in the future";
  }
  if (body.date !== today) {
    return "that day's board is closed — rankings only accept today's date";
  }
  if (!isValidDeviceId(body.deviceId)) {
    return "a valid deviceId is required";
  }
  if (!Number.isInteger(body.clicks) || body.clicks < 1 || body.clicks > RANK_MAX_CLICKS) {
    return "clicks must be a whole number from 1 to 20";
  }
  if (!Number.isInteger(body.hints) || body.hints < 0 || body.hints > RANK_MAX_CLICKS) {
    return "hints must be a whole number from 0 to 20";
  }
  if (
    typeof body.timeSeconds !== "number" ||
    !Number.isFinite(body.timeSeconds) ||
    body.timeSeconds < 0 ||
    body.timeSeconds > RANK_MAX_TIME_SECONDS
  ) {
    return "timeSeconds must be a number of seconds from 0 to 86400";
  }
  if (body.clicks === 1 && body.timeSeconds < RANK_MIN_TIME_1_CLICK_SECONDS) {
    return "that time is too fast for a 1-click solve";
  }
  return null;
}

// Rank order: combined score (clicks + hints, lowest wins), then
// fewest clicks, then fastest time. submittedAt breaks exact ties
// deterministically (earlier wins).
function rankCompare(a, b) {
  return (
    (a.clicks + a.hints) - (b.clicks + b.hints) ||
    a.clicks - b.clicks ||
    a.timeSeconds - b.timeSeconds ||
    (a.submittedAt || 0) - (b.submittedAt || 0)
  );
}

// All entries for one date's board in one mode, best first. Each
// entry carries its deviceId (from the key) plus the stored score
// fields. mode defaults to "normal" (the original board).
async function getRankBoard(env, date, mode = "normal") {
  const prefix = rankKeyPrefix(date, mode);
  const entries = [];
  let cursor;
  do {
    const page = await env.COUNTERS.list({ prefix, cursor });
    for (const key of page.keys) {
      const raw = await env.COUNTERS.get(key.name);
      if (!raw) continue;
      try {
        const e = JSON.parse(raw);
        if (
          e &&
          Number.isInteger(e.clicks) &&
          Number.isInteger(e.hints) &&
          Number.isFinite(e.timeSeconds)
        ) {
          entries.push({
            deviceId: key.name.slice(prefix.length),
            clicks: e.clicks,
            hints: e.hints,
            timeSeconds: e.timeSeconds,
            submittedAt: e.submittedAt || 0,
          });
        }
      } catch (err) {
        // Skip a bad entry rather than failing the whole board.
      }
    }
    cursor = page.cursor;
  } while (cursor);
  entries.sort(rankCompare);
  return entries;
}

// Public shape for the leaderboard: rank + score only, never deviceId.
function rankTop(entries) {
  return entries.slice(0, 10).map((e, i) => ({
    rank: i + 1,
    clicks: e.clicks,
    hints: e.hints,
    timeSeconds: e.timeSeconds,
  }));
}

async function getTotals(env) {
  const today = todayStr();
  const [totalRaw, dayRaw] = await Promise.all([
    env.COUNTERS.get("total"),
    env.COUNTERS.get("day:" + today),
  ]);
  const total = totalRaw ? JSON.parse(totalRaw) : { totalPlays: 0, totalUnique: 0 };
  const day = dayRaw ? JSON.parse(dayRaw) : { plays: 0, unique: 0 };
  return {
    totalPlays: num(total.totalPlays),
    totalUnique: num(total.totalUnique),
    playsToday: num(day.plays),
    uniqueToday: num(day.unique),
    date: today, // SGT date these "today" figures belong to
  };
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
    // one entry per Singapore day with a stored day: key, including today.
    // Used by the game's "Our journey" graph page.
    if (request.method === "GET" && url.pathname === "/history") {
      try {
        const listed = await env.COUNTERS.list({ prefix: "day:" });
        const days = [];
        for (const key of listed.keys) {
          const date = key.name.slice(4);
          const raw = await env.COUNTERS.get(key.name);
          const day = raw ? JSON.parse(raw) : { plays: 0, unique: 0 };
          days.push({ date, plays: num(day.plays), unique: num(day.unique) });
        }
        days.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        return json({ days });
      } catch (e) {
        return json({ error: "history unavailable" }, 500);
      }
    }

    // --- Read the public totals -------------------------------------------
    if (request.method === "GET" && (url.pathname === "/stats" || url.pathname === "/")) {
      try {
        return json(await getTotals(env));
      } catch (e) {
        return json({ error: "stats unavailable" }, 500);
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
        return json({ error: "origin not allowed" }, 403);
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
      // one rankings use, canlinkmeh:device-id:v1), sent with POST /play
      // since 3 Dec 2026. It survives wifi <-> mobile-data switches, so
      // one player counts once however they connect. The stored
      // totalUnique (143 at 3 Dec 2026) stays the baseline; from here on
      // it only grows for device IDs never seen before. A device first
      // seen after the switch counts once more even if that person played
      // before the switch under IP counting — a small one-time inflation
      // that cannot be backfilled, because old plays carry no device ID.
      // Calls with no (or an invalid) deviceId — e.g. old cached game
      // versions — fall back to the previous IP-hash identity, so they
      // still count and never break.
      // request.headers.get("CF-Connecting-IP") is set by Cloudflare.
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const today = todayStr();
      const visitorHash = await sha256Hex(ip + "|" + today);
      // Ever identity (IP fallback only): hash of IP ALONE (no date).
      const everHash = await sha256Hex(ip);
      // Dedupe keys: device IDs (32 hex) can never collide with the old
      // IP-hash keys (64 hex), so the same "u:" / "seen:" prefixes are
      // safe to reuse — "seen:" + deviceId is a different key from
      // "seen:" + sha256(ip), and likewise for "u:".
      const todayKey = deviceId
        ? "u:" + today + ":" + deviceId
        : "u:" + today + ":" + visitorHash;
      const everKey = deviceId ? "seen:" + deviceId : "seen:" + everHash;

      // Light rate limit: max 10 plays per visitor per minute. The key
      // expires after 2 minutes, so it costs one extra KV write per play
      // at most — counted in the free-tier note at the top of this file.
      const rlKey = "rl:" + visitorHash.slice(0, 16) + ":" + Math.floor(Date.now() / 60000);
      const rlCount = num(await env.COUNTERS.get(rlKey));
      if (rlCount >= 10) {
        return json({ error: "rate limited, try again in a minute" }, 429);
      }

      try {
        const [totalRaw, dayRaw, seenToday, seenEver] = await Promise.all([
          env.COUNTERS.get("total"),
          env.COUNTERS.get("day:" + today),
          env.COUNTERS.get(todayKey),
          env.COUNTERS.get(everKey),
        ]);
        const total = totalRaw ? JSON.parse(totalRaw) : { totalPlays: 0, totalUnique: 0 };
        const day = dayRaw ? JSON.parse(dayRaw) : { plays: 0, unique: 0 };

        total.totalPlays = num(total.totalPlays) + 1;
        day.plays = num(day.plays) + 1;
        const isNewToday = !seenToday;
        const isNewEver = !seenEver;
        if (isNewToday) day.unique = num(day.unique) + 1;
        if (isNewEver) total.totalUnique = num(total.totalUnique) + 1;

        const writes = [
          env.COUNTERS.put("total", JSON.stringify(total)),
          env.COUNTERS.put("day:" + today, JSON.stringify(day)),
          env.COUNTERS.put(rlKey, String(rlCount + 1), { expirationTtl: 120 }),
        ];
        if (isNewToday) {
          // Expires after ~2 days; only needed to dedupe "today".
          writes.push(
            env.COUNTERS.put(todayKey, "1", { expirationTtl: 172800 })
          );
        }
        if (isNewEver) {
          // Kept forever: marks this visitor as counted in totalUnique.
          writes.push(env.COUNTERS.put(everKey, "1"));
        }
        await Promise.all(writes);

        return json({
          ok: true,
          kind,
          totalPlays: total.totalPlays,
          totalUnique: total.totalUnique,
          playsToday: day.plays,
          uniqueToday: day.unique,
          date: today,
        });
      } catch (e) {
        // Most likely the free-tier write limit (1,000/day) or the
        // 1-write-per-second same-key limit. Fail quietly — the game
        // must never break because counting failed.
        return json({ error: "could not record play, try again later" }, 503);
      }
    }

    // --- Feedback ---------------------------------------------------------
    // POST /feedback — submit rating (1–5) + message + optional name.
    if (request.method === "POST" && url.pathname === "/feedback") {
      const origin = request.headers.get("Origin");
      if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: "origin not allowed" }, 403);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "invalid JSON" }, 400);
      }
      const rating = body && body.rating;
      const message = body && typeof body.message === "string" ? body.message.trim() : "";
      const name = body && typeof body.name === "string" ? body.name.trim() : "";
      const problem = feedbackProblem(rating, message, name);
      if (problem) return json({ error: problem }, 400);

      // Rate limit: max 3 feedbacks per IP per hour.
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const fbRlKey = "fb-rl:" + (await sha256Hex(ip)).slice(0, 16) + ":" + Math.floor(Date.now() / 3600000);
      const fbRlCount = num(await env.COUNTERS.get(fbRlKey));
      if (fbRlCount >= 3) {
        return json({ error: "too many — please try again later" }, 429);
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
        await Promise.all([
          env.COUNTERS.put("feedback:" + id, JSON.stringify(entry)),
          env.COUNTERS.put(fbRlKey, String(fbRlCount + 1), { expirationTtl: 3600 }),
        ]);
        return json({ ok: true, id });
      } catch (e) {
        return json({ error: "could not save feedback, try again later" }, 503);
      }
    }

    // GET /feedback — public list, newest first, with average + counts.
    if (request.method === "GET" && url.pathname === "/feedback") {
      try {
        const listed = await env.COUNTERS.list({ prefix: "feedback:" });
        const entries = [];
        for (const key of listed.keys) {
          const raw = await env.COUNTERS.get(key.name);
          if (!raw) continue;
          try {
            const e = JSON.parse(raw);
            if (e && Number.isInteger(e.rating) && typeof e.message === "string") entries.push(e);
          } catch (e) { /* skip a bad entry */ }
        }
        entries.sort((a, b) => (b.ts || 0) - (a.ts || 0));
        const total = entries.length;
        const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
        let sum = 0;
        for (const e of entries) {
          counts[e.rating] = (counts[e.rating] || 0) + 1;
          sum += e.rating;
        }
        const average = total ? Math.round((sum / total) * 10) / 10 : 0;
        return json({
          feedback: entries.slice(0, 100).map((e) => ({
            id: e.id, rating: e.rating, message: e.message,
            name: e.name || "", date: e.date || "",
          })),
          total, average, counts,
        });
      } catch (e) {
        return json({ error: "feedback unavailable" }, 500);
      }
    }

    // DELETE /feedback?id=<id> — admin only. Requires header
    // X-Admin-Key equal to the FEEDBACK_ADMIN_KEY Worker secret.
    // Used by the maker (via Muse) to remove improper feedback.
    if (request.method === "DELETE" && url.pathname === "/feedback") {
      const adminKey = env.FEEDBACK_ADMIN_KEY;
      if (!adminKey) {
        return json({ error: "delete is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "not authorized" }, 401);
      }
      const id = url.searchParams.get("id") || "";
      if (!id || !/^[a-z0-9-]+$/i.test(id)) {
        return json({ error: "a valid feedback id is required" }, 400);
      }
      try {
        await env.COUNTERS.delete("feedback:" + id);
        return json({ ok: true, id });
      } catch (e) {
        return json({ error: "could not delete feedback" }, 503);
      }
    }

    // --- Anonymous daily rankings ------------------------------------
    // POST /rank — submit one score for TODAY's daily puzzle.
    // Body: {date: "YYYY-MM-DD", deviceId, clicks, hints, timeSeconds},
    // plus optional mode: "flip" for the flip board (mode absent or
    // "normal" is the normal board; ?mode=flip is also accepted, but
    // body and query must not disagree). One entry per device ID per
    // date per mode: a second submission from the same device for the
    // same date and mode is kept out — it returns the existing
    // entry's rank instead of overwriting it (replays don't count).
    // Response: {ok, date, mode, rank, total, top: [...]} where top
    // is the top 10 as {rank, clicks, hints, timeSeconds}. mode is
    // always echoed so the game can detect a Worker that ignored it.
    if (request.method === "POST" && url.pathname === "/rank") {
      const origin = request.headers.get("Origin");
      if (origin && !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: "origin not allowed" }, 403);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "invalid JSON" }, 400);
      }
      const problem = rankProblem(body);
      if (problem) return json({ error: problem }, 400);

      // Mode may come from the body (preferred) or the query string;
      // if both are given they must agree. rankProblem has already
      // validated body.mode; an invalid or conflicting query mode is
      // rejected here, never silently treated as the normal board.
      const queryModeRaw = url.searchParams.get("mode");
      const queryMode = parseRankMode(queryModeRaw);
      if (queryMode === null) {
        return json({ error: "mode must be 'normal' or 'flip'" }, 400);
      }
      const bodyMode = parseRankMode(body.mode);
      const queryModePresent = queryModeRaw !== null && queryModeRaw !== "";
      const bodyModePresent =
        body.mode !== undefined && body.mode !== null && body.mode !== "";
      if (queryModePresent && bodyModePresent && queryMode !== bodyMode) {
        return json({ error: "mode in body and query disagree" }, 400);
      }
      const mode = bodyModePresent ? bodyMode : queryMode;

      const date = body.date;
      const deviceId = body.deviceId.trim();
      const key = rankKeyPrefix(date, mode) + deviceId;

      // Rate limit: max 5 submissions per IP per hour (same pattern
      // as feedback), shared across normal and flip submissions.
      // Checked before the duplicate lookup so a flood
      // of repeat posts can't make the Worker list the board each time.
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const rlKey = "rank-rl:" + (await sha256Hex(ip)).slice(0, 16) + ":" + Math.floor(Date.now() / 3600000);
      const rlCount = num(await env.COUNTERS.get(rlKey));
      if (rlCount >= RANK_MAX_SUBMITS_PER_IP_PER_HOUR) {
        return json({ error: "too many — please try again later" }, 429);
      }

      try {
        // Duplicate: the first submission stands, replays don't count.
        // Return the board as it stands, without writing or burning
        // the rate-limit allowance.
        const existingRaw = await env.COUNTERS.get(key);
        if (existingRaw) {
          const board = await getRankBoard(env, date, mode);
          const rank = board.findIndex((e) => e.deviceId === deviceId) + 1;
          return json({
            ok: true,
            duplicate: true,
            date,
            mode,
            rank: rank || null,
            total: board.length,
            top: rankTop(board),
          });
        }

        const entry = {
          clicks: body.clicks,
          hints: body.hints,
          timeSeconds: body.timeSeconds,
          submittedAt: Date.now(),
        };
        await Promise.all([
          env.COUNTERS.put(key, JSON.stringify(entry)),
          env.COUNTERS.put(rlKey, String(rlCount + 1), { expirationTtl: 3600 }),
        ]);

        const board = await getRankBoard(env, date, mode);
        // KV is eventually consistent: if the just-written entry has
        // not shown up in the list yet, merge it in so the player's
        // own rank is still right.
        if (!board.some((e) => e.deviceId === deviceId)) {
          board.push({ deviceId, ...entry });
          board.sort(rankCompare);
        }
        const rank = board.findIndex((e) => e.deviceId === deviceId) + 1;
        return json({
          ok: true,
          date,
          mode,
          rank: rank || null,
          total: board.length,
          top: rankTop(board),
        });
      } catch (e) {
        return json({ error: "could not save score, try again later" }, 503);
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
        return json({ error: "mode must be 'normal' or 'flip'" }, 400);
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
          return json({ error: "a valid deviceId is required" }, 400);
        }
        const seen = {};
        const dates = [];
        for (const part of datesParam.split(",")) {
          const d = part.trim();
          if (!d || seen[d]) continue;
          seen[d] = 1;
          if (!isRealDateStr(d)) {
            return json({ error: "dates must be real dates in YYYY-MM-DD form" }, 400);
          }
          dates.push(d);
          if (dates.length >= 5) break;
        }
        if (!dates.length) {
          return json({ error: "at least one date is required" }, 400);
        }
        try {
          const days = [];
          for (const d of dates) {
            if (d < RANK_LAUNCH_DATE || d > todayStr()) continue;
            const board = await getRankBoard(env, d, mode);
            const rank = board.findIndex((e) => e.deviceId === deviceId) + 1;
            if (rank) days.push({ date: d, mode, rank, total: board.length });
          }
          return json({ deviceId, mode, days });
        } catch (e) {
          return json({ error: "rankings unavailable" }, 500);
        }
      }
      const date = url.searchParams.get("date") || todayStr();
      if (!isRealDateStr(date)) {
        return json({ error: "date must be a real date in YYYY-MM-DD form" }, 400);
      }
      if (date < RANK_LAUNCH_DATE) {
        return json({ error: "rankings start 4 Dec 2026 — there is no board before then" }, 400);
      }
      if (date > todayStr()) {
        return json({ error: "date is in the future" }, 400);
      }
      const deviceId = url.searchParams.get("deviceId") || "";
      try {
        const board = await getRankBoard(env, date, mode);
        const result = { date, mode, total: board.length, top: rankTop(board) };
        if (deviceId) {
          const rank = board.findIndex((e) => e.deviceId === deviceId) + 1;
          result.rank = rank || null;
        }
        return json(result);
      } catch (e) {
        return json({ error: "rankings unavailable" }, 500);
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
        return json({ error: "admin is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "not authorized" }, 401);
      }
      const mode = parseRankMode(url.searchParams.get("mode"));
      if (mode === null) {
        return json({ error: "mode must be 'normal' or 'flip'" }, 400);
      }
      const date = url.searchParams.get("date") || todayStr();
      if (!isRealDateStr(date)) {
        return json({ error: "date must be a real date in YYYY-MM-DD form" }, 400);
      }
      if (date < RANK_LAUNCH_DATE) {
        return json({ error: "rankings start 4 Dec 2026 — there is no board before then" }, 400);
      }
      if (date > todayStr()) {
        return json({ error: "date is in the future" }, 400);
      }
      const rank = Number(url.searchParams.get("rank"));
      if (!Number.isInteger(rank) || rank < 1) {
        return json({ error: "rank must be a whole number of 1 or more" }, 400);
      }
      try {
        const board = await getRankBoard(env, date, mode);
        const entry = board[rank - 1];
        if (!entry) {
          return json({ error: "no entry at rank " + rank + " — only " + board.length + " on the board" }, 404);
        }
        return json({
          date,
          mode,
          rank,
          total: board.length,
          deviceId: entry.deviceId,
          clicks: entry.clicks,
          hints: entry.hints,
          timeSeconds: entry.timeSeconds,
        });
      } catch (e) {
        return json({ error: "rankings unavailable" }, 500);
      }
    }

    // DELETE /admin/rank?date=YYYY-MM-DD&(rank=N|deviceId=...)[&mode=flip]
    // — admin only. Delete ONE ranking entry from one day's board
    // (the flip board with mode=flip; any other mode is a 400): the
    // entry currently at rank N, or the given device's entry. If
    // both rank and deviceId are given they must refer to the same
    // entry. REQUIRES admin key: header X-Admin-Key must equal the
    // FEEDBACK_ADMIN_KEY Worker secret, same as DELETE /feedback.
    // date defaults to today (SGT). Returns {ok, date, mode, rank,
    // total, clicks, hints, timeSeconds} where rank is the deleted
    // entry's rank and total is the board size after deletion. The
    // device ID is never echoed. Only that one board key is
    // deleted — the experiments whitelist, the other mode's board,
    // and every other entry are untouched. Never call from the game.
    if (request.method === "DELETE" && url.pathname === "/admin/rank") {
      const adminKey = env.FEEDBACK_ADMIN_KEY;
      if (!adminKey) {
        return json({ error: "admin is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "not authorized" }, 401);
      }
      const mode = parseRankMode(url.searchParams.get("mode"));
      if (mode === null) {
        return json({ error: "mode must be 'normal' or 'flip'" }, 400);
      }
      const date = url.searchParams.get("date") || todayStr();
      if (!isRealDateStr(date)) {
        return json({ error: "date must be a real date in YYYY-MM-DD form" }, 400);
      }
      if (date < RANK_LAUNCH_DATE) {
        return json({ error: "rankings start 4 Dec 2026 — there is no board before then" }, 400);
      }
      if (date > todayStr()) {
        return json({ error: "date is in the future" }, 400);
      }
      const rankParam = url.searchParams.get("rank");
      const deviceId = (url.searchParams.get("deviceId") || "").trim();
      let rank = null;
      if (rankParam !== null && rankParam !== "") {
        rank = Number(rankParam);
        if (!Number.isInteger(rank) || rank < 1) {
          return json({ error: "rank must be a whole number of 1 or more" }, 400);
        }
      }
      if (deviceId && !isValidDeviceId(deviceId)) {
        return json({ error: "a valid deviceId is required" }, 400);
      }
      if (rank === null && !deviceId) {
        return json({ error: "rank or deviceId is required" }, 400);
      }
      try {
        const board = await getRankBoard(env, date, mode);
        let index = -1;
        if (deviceId) {
          index = board.findIndex((e) => e.deviceId === deviceId);
          if (index === -1) {
            return json({ error: "no entry for that device on the board" }, 404);
          }
          if (rank !== null && rank !== index + 1) {
            return json({ error: "rank and deviceId do not match — that device is at rank " + (index + 1) }, 400);
          }
        } else {
          index = rank - 1;
          if (!board[index]) {
            return json({ error: "no entry at rank " + rank + " — only " + board.length + " on the board" }, 404);
          }
        }
        const entry = board[index];
        await env.COUNTERS.delete(rankKeyPrefix(date, mode) + entry.deviceId);
        return json({
          ok: true,
          date,
          mode,
          rank: index + 1,
          total: board.length - 1,
          clicks: entry.clicks,
          hints: entry.hints,
          timeSeconds: entry.timeSeconds,
        });
      } catch (e) {
        return json({ error: "rankings unavailable" }, 500);
      }
    }

    // --- Experimental features whitelist -------------------------------
    // GET /experiments?deviceId=... — is this device whitelisted for
    // experimental features (e.g. the search bar)? Reads the KV key
    // "experiments:whitelist", a JSON array of device IDs; a missing
    // key means nobody is whitelisted. Public read, but it only
    // answers about the one device ID asked — never the whole list.
    if (request.method === "GET" && url.pathname === "/experiments") {
      const deviceId = (url.searchParams.get("deviceId") || "").trim();
      if (!isValidDeviceId(deviceId)) {
        return json({ error: "a valid deviceId is required" }, 400);
      }
      try {
        const raw = await env.COUNTERS.get("experiments:whitelist");
        const list = raw ? JSON.parse(raw) : [];
        const whitelisted = Array.isArray(list) && list.includes(deviceId);
        return json({ deviceId, whitelisted });
      } catch (e) {
        return json({ error: "whitelist unavailable" }, 500);
      }
    }

    // POST /admin/experiments-whitelist — admin only. Replace the
    // experiments whitelist. Body: {deviceIds: [...]} of 32-hex
    // device IDs. REQUIRES admin key: header X-Admin-Key must equal
    // the FEEDBACK_ADMIN_KEY Worker secret, same as DELETE /feedback.
    if (request.method === "POST" && url.pathname === "/admin/experiments-whitelist") {
      const adminKey = env.FEEDBACK_ADMIN_KEY;
      if (!adminKey) {
        return json({ error: "admin is not configured — set the FEEDBACK_ADMIN_KEY secret in the Worker first" }, 503);
      }
      const supplied = request.headers.get("X-Admin-Key") || "";
      if (supplied !== adminKey) {
        return json({ error: "not authorized" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch (e) {
        return json({ error: "invalid JSON" }, 400);
      }
      const ids = body && body.deviceIds;
      // Strict 32-hex: the game's device IDs are 32 hex chars. (The
      // shared isValidDeviceId helper is deliberately lenient — it
      // also accepts old IP-hash fallbacks — so it must not be used
      // here, or junk IDs could land on the whitelist.)
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && /^[0-9a-f]{32}$/i.test(id.trim()))) {
        return json({ error: "deviceIds must be an array of 32-hex device IDs" }, 400);
      }
      const clean = [...new Set(ids.map((id) => id.trim()))];
      try {
        await env.COUNTERS.put("experiments:whitelist", JSON.stringify(clean));
        return json({ ok: true, count: clean.length });
      } catch (e) {
        return json({ error: "could not save whitelist" }, 503);
      }
    }

    return json({ error: "not found — use GET /stats or POST /play" }, 404);
  },

};
