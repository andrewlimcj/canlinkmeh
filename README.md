# CanLinkMeh

A daily Wikipedia link game. Link two unrelated Singapore words — a start and a finish — by clicking only links inside Wikipedia articles, in as few clicks as possible.

**Live:** https://canlinkmeh.fyi/
**Repo:** `andrewlimcj/canlinkmeh`

There is no minimum-click gate for the player. The joy is finishing at all, even in 20 clicks. Ideal (shortest) counts exist only for verification and hints, and are never shown.

## Architecture

Static single-page app. No backend, no build step, no framework.

- One file: `index.html` — markup, CSS, and JS.
- Hosting: GitHub Pages from `main`, custom domain `canlinkmeh.fyi` with **Enforce HTTPS** enabled.
- Runtime data: Wikipedia API (live) + two static JSON assets (`puzzles.json`, per-date `dist-*.json`).
- Analytics is the only non-static piece, and it is optional: a separate Cloudflare Worker (see [Analytics](#analytics)). If it is down, the game is unaffected.

## Repo layout

```text
.
├── index.html                  # the entire game
├── worker.js                   # Cloudflare Worker source for the plays counter
└── assets/
    ├── puzzles.json            # daily puzzles + tutorial
    └── dist-YYYY-MM-DD.json    # per-puzzle BFS distance map, e.g. dist-2026-11-30.json
```

## Gameplay data flow

### Puzzles

`assets/puzzles.json` is looked up by puzzle date, not by index. Blurbs are baked in as full sentences and rendered as the first two sentences under the daily card.

```json
{
  "puzzles": [
    {
      "date": "2026-11-30",
      "start": "Teh tarik",
      "end": "Haw Par Villa",
      "ideal": 4,
      "blurb": "..."
    }
  ],
  "tutorial": {
    "start": "Kaya toast",
    "end": "Bubble tea",
    "ideal": 3
  }
}
```

`ideal` is internal only. It is not rendered, and there is no "Can finish in N" copy in the UI.

### Article fetching

Articles are fetched live from Wikipedia with `action=parse`. Four routes are tried in order, because CORS and network behaviour vary by client:

1. Direct MediaWiki API
2. JSONP (`callback=`)
3. REST API
4. CORS relay

```http
GET https://en.wikipedia.org/w/api.php?action=parse&page=<Title>
    &prop=text&format=json&origin=*
```

Parsed HTML is kept in an in-memory cache for the session, and likely next pages are prefetched so navigation feels instant. A failed load does not count as a click and does not advance the timer (see [Scoring](#scoring-and-state)).

### Link extraction — main body only

Only main-body links are playable. That means links inside:

- paragraphs (`<p>`)
- bullet lists in the body
- body tables (`<td>` / `<th>`)

Excluded: navbox, infobox, sidebar, categories, and references.

Two simpler approaches were tried and rejected:

- `prop=links` — returns every link on the page, including navbox links, so it creates shortcuts that are not in the article text.
- Naive `<li>` extraction — list items in navboxes are also `<li>`, so it has the same leak.

The extractor walks the parsed DOM and filters by ancestor/container type. If you change it, re-verify the tutorial: Kaya toast → Bubble tea must be exactly 3 clicks via Singaporean cuisine → Grass jelly, with no 1- or 2-click shortcut.

The target, when present on the current page, is rendered as a large green `FINISH` chip rather than a normal link.

## Hint system

Hints are not computed at runtime. Each puzzle ships a precomputed distance map, built offline by reverse breadth-first search (BFS) from the target over Singapore-related main-body links only.

```text
assets/dist-2026-11-30.json
```

```json
{
  "Singaporean cuisine": [2, "Grass jelly", "Grass jelly is a classic Singapore dessert..."],
  "Grass jelly":         [1, "Bubble tea", "..."]
}
```

Format per page:

```text
{ "<Page title>": [<distance>, <nextPage>, <rationale>] }
```

Hint behaviour:

- Intersect the links on the current page with the dist map.
- Pick the unvisited link with the smallest `distance`.
- Print its `rationale` verbatim from the file. Do not paraphrase it in code.
- If the current page is not in the map (off-map / no dist file for that date), fall back to a generic hint.

Distances and ideal counts are never exposed to the player. They are used internally for hints and for share-card dot colours:

| Distance to target | Dot |
| --- | --- |
| 3 or more | Red |
| 2 | Orange |
| 1 | Yellow |
| 0 (target) | Green |

Off-map pages fall back to a positional gradient. The last dot is always green.

## Scoring and state

All state is client-side, in per-origin `localStorage`. There is no account and no server-side score. Clearing site data wipes scores, and scores do not carry across origins (for example, the Muse preview link and `canlinkmeh.fyi` have separate stores).

Rules:

- One scored attempt per day. The first finish **or** give-up locks the day.
- Replays after locking are practice only. They never update the official result, history, or share card.
- Best result ordering: fewest clicks → fewest hints → fastest time.
- History and streak count official attempts only. A give-up counts toward the streak.
- History is clamped to the first puzzle date, 30 Nov 2026. No "Not played" rows are generated for earlier dates.

Timer fairness:

- Starts only after the first article has loaded.
- Pauses during article loads.
- A failed load does not count as a click.

## Sharing

Two outputs, generated in `index.html`:

- On-page share card: start → end, one coloured dot per click (colours per the table above), clicks, time, and hints. It deliberately does **not** include the route taken.
- Instagram image: a 1080×1080 PNG rendered on a `<canvas>`, with the same summary.

Sharing uses the Web Share API where available, with a download fallback on desktop:

```js
await navigator.share({ files: [pngFile] }); // OS share sheet
// fallback: trigger a download of the same PNG
```

> [!NOTE]
> The OS share sheet cannot be filtered to Instagram only. On Android and iOS the sheet lists every app that accepts images (Telegram, WhatsApp, Instagram, Mail, and so on), and a website has no API to whitelist one app or share directly into Instagram. The button therefore hands the PNG to the OS; posting in Instagram is a manual step from there.

## Analytics

The site itself stays static. Counts come from a Cloudflare Worker backed by KV.

```text
Worker:  canlinkmeh-counter
URL:     https://canlinkmeh-counter.ndrewlcj.workers.dev
Source:  worker.js
Binding: COUNTERS (KV namespace: canlinkmeh-counters)
```

```http
GET  /stats   -> { "total": <plays all-time>, "today": <unique players today> }
POST /play    -> records one play, returns updated stats
```

Semantics:

- One play is counted per game start.
- `total` is all-time plays. The counter started at 1 (a test play on launch day, 30 Nov 2026).
- Unique players today = `SHA-256(IP + UTC date)`. Raw IPs are never stored.
- The footer renders this as: `X plays since launch · Y players today`.
- Failure mode: if the Worker is unreachable, the stats line stays hidden and gameplay is unaffected.

Free-tier headroom: roughly 3 KV writes per play against a 1,000 writes/day cap, so about 200–300 plays/day. Move to Workers Paid ($5/mo) if it goes viral.

## Deployment

```bash
# edit index.html / assets, then:
git add -A && git commit -m "..." && git push origin main
```

GitHub Pages deploys from `main`. Expect a lag of a few minutes after a push before the live site changes; hard-refresh to bypass cache when verifying.

Custom domain DNS (registrar / Cloudflare, **DNS only** — no proxy):

```text
canlinkmeh.fyi        A      185.199.108.153
canlinkmeh.fyi        A      185.199.109.153
canlinkmeh.fyi        A      185.199.110.153
canlinkmeh.fyi        A      185.199.111.153
www.canlinkmeh.fyi    CNAME  andrewlimcj.github.io
```

The Worker is deployed separately from the Pages site (`worker.js` + the `COUNTERS` KV binding). Changing it does not require a Pages deploy, and vice versa.

## Adding a new puzzle

1. Add an entry to `assets/puzzles.json` with `date`, `start`, `end`, `ideal`, and `blurb`. Start and end should be unrelated, so a bridge is forced, and the shortest path should be at least 3 clicks.
2. Verify a path exists with a Singapore-only BFS over main-body links (same extraction rules as the game). Record the shortest count as `ideal`.
3. Generate the distance map for that date and save it as `assets/dist-YYYY-MM-DD.json` in the `{ page: [distance, nextPage, rationale] }` format above. Every puzzle needs its own dist file; a missing file degrades hints to the generic fallback and dots to the positional gradient, with a 404 handled gracefully.
4. Play it end to end, check the hint on the start page points along a shortest path, and confirm the share dots colour correctly.
5. Commit `puzzles.json` and the new dist file together and push.

## Credit

All articles and links in the game come from Wikipedia.
