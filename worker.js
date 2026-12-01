// ============================================================================
// CanLinkMeh counter — Cloudflare Worker + KV (free tier)
// -----------------------------------------------------------------------------
// WHAT IT DOES
//   A tiny public counter for the CanLinkMeh game (https://canlinkmeh.fyi/).
//   - POST /play   — record one play (daily or tutorial). Increments
//                     total plays, today's plays, and today's unique visitors.
//   - GET  /stats  — read the public totals as JSON. No auth needed to read.
//   - GET  /       — same as /stats (handy for a quick browser check).
//
//   Unique visitors are APPROXIMATE: the visitor's IP is SHA-256 hashed
//   together with the current date (Asia/Singapore) and only the hash is stored — raw
//   IPs are never stored. Each hash is counted once per day. Shared Wi-Fi,
//   VPNs and carrier NAT will under-count; one person on two networks in a
//   day will over-count. Good enough for a fun side project.
//
//   There is NO reset/delete endpoint on purpose: nothing public can wipe
//   the counts. To reset, delete the keys in the Cloudflare dashboard
//   (Workers & Pages -> KV -> your namespace) or via wrangler.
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
//     If the game ever goes viral, upgrade to Workers Paid ($5/month,
//     10M reads / 1M writes included) or move the counter to a Durable
//     Object, which is designed for exact counters. No code change in the
//     game is needed — only the Worker.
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
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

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
      try {
        const body = await request.json();
        if (body && (body.kind === "daily" || body.kind === "tutorial")) {
          kind = body.kind;
        }
      } catch (e) {
        // Empty / malformed body: treat as a daily play, don't fail.
      }

      // Visitor identity: hash of IP + SGT date. Raw IP is never stored.
      // request.headers.get("CF-Connecting-IP") is set by Cloudflare.
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const today = todayStr();
      const visitorHash = await sha256Hex(ip + "|" + today);
      // Ever identity: hash of IP ALONE (no date) — used only for the
      // all-time unique count, so a player returning on a later day is
      // NOT counted as a new unique player. The stored totalUnique is
      // the baseline (49 at 1 Dec 2026, the sum of daily uniques before
      // this fix, since the old ever-hash included the date); from here
      // on, totalUnique only grows for IPs never seen before. Returning
      // pre-fix players will count once more on their first return —
      // a small one-time inflation that cannot be backfilled, because
      // the old seen: keys were daily hashes.
      const everHash = await sha256Hex(ip);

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
          env.COUNTERS.get("u:" + today + ":" + visitorHash),
          env.COUNTERS.get("seen:" + everHash),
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
            env.COUNTERS.put("u:" + today + ":" + visitorHash, "1", { expirationTtl: 172800 })
          );
        }
        if (isNewEver) {
          // Kept forever: marks this visitor hash as counted in totalUnique.
          writes.push(env.COUNTERS.put("seen:" + everHash, "1"));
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

    return json({ error: "not found — use GET /stats or POST /play" }, 404);
  },
};
