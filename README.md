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

All state is client-side, in per-origin `localStorage`. There is no account and no server-side score. Clearing site data wipes scores, and scores do not carry across origins (for example, a preview link and canlinkmeh.fyi have separate stores).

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

## Challenges and how they were solved

1. **Template links leaked into extraction.**
  - **Problem:** Links returned by the Wikipedia API include links that are not part of the article text. Navbox, infobox and other template links were counted as playable steps, which created shortcuts that do not exist in the body of an article — for example, Flag of Singapore → Education in Singapore and Tourism in Singapore → Haw Par Villa were navbox-only connections.
  - **Solution:** Extraction was moved to parsed article HTML returned by `action=parse`. A DOM-based extractor was implemented that collects links only from main-body containers — paragraphs (`<p>`), body list items (`<li>`), and body table cells (`<td>` and `<th>`) — and excludes any link with a navbox, infobox, sidebar, metadata, reflist, toc or hatnote ancestor. The target is detected from the same filtered set, so a finish link is only offered when it appears in the main body.
    - **Considered but not chosen:** The MediaWiki `prop=links` API was rejected because it returns every link on the page, including template links, with no indication of where a link appears. Naive `<li>` extraction was rejected for the same reason, because navbox lists are also rendered as list items. Restricting extraction to the lead section only was rejected because valid body links beyond the lead would be missed and many intended routes would break. A blocklist of known template or navbox titles was rejected because templates are renamed and restructured over time, so the list would be fragile and incomplete.
2. **Shortest paths had to be verified main-body only.**
  - **Problem:** A route that appears valid in raw link data can collapse once template links are excluded. Edge cases also affect the count: a section link counts as a playable step (for example, Kaya toast → BreadTalk via a Toast Box section link), and a redirect counts as its resolved target (for example, Fort Canning Park and Punggol MRT station). Because Wikipedia is live and editable, a path that is shortest on one day can change later.
  - **Solution:** Shortest paths are verified offline with a reverse breadth-first search (BFS) from the target, built over Singapore-related pages using exactly the same main-body extraction rules as the game. Each step of a candidate route is checked against live parsed HTML, redirects are normalised to their target title before distance is recorded, and section links are treated as navigation to the linked page. The result is stored per puzzle as a `dist-YYYY-MM-DD.json` file in the form `{ page: [distance, nextPage, rationale] }`, and routes are re-checked before a puzzle is shipped.
    - **Considered but not chosen:** A BFS over `prop=links` data was rejected because it overcounts connections and produces false shortest paths that are not playable in the game. Manual playtesting alone was rejected because it is not exhaustive and a shorter alternative route can easily be missed. A forward BFS computed at runtime from the start page was rejected because it would require crawling many live pages in the browser, with high latency and repeated API and CORS failures. External Wikipedia graph datasets were rejected because they are stale relative to the live site and do not apply the game's main-body or Singapore-only filtering.
3. **Hints spoiled the route and looped back.**
  - **Problem:** Early hints could suggest a page that had already been visited as the next step, causing a loop, or could give away too much of the route by naming the penultimate page, stating the remaining distance, or describing the final step explicitly.
  - **Solution:** Hints are served from the precomputed dist file rather than computed at runtime. The links on the current page are intersected with the dist map, pages already visited in the current attempt are excluded, and the unvisited link with the smallest distance is selected. Only the rationale stored in the dist file for that link is printed, verbatim. Distance, via-steps and any wording that identifies a step as the last step are never shown. If the current page is not in the dist map, a generic fallback hint is shown instead of a page-specific suggestion.
    - **Considered but not chosen:** Showing the full shortest path or the next two steps was rejected because it removes the puzzle rather than assisting with it. Showing the numeric distance to the target was rejected because it turns the hint into an optimal-path oracle and encourages distance-chasing instead of reading the article. Selecting the smallest-distance link without excluding visited pages was rejected because it caused the original looping behaviour. Generating hint text at runtime was rejected because the wording could be inconsistent, could reference a link that is not present on the current page, and would add latency to a step that can be answered from the static dist file. Removing hints entirely was rejected because a player who is stuck would have no recovery path other than giving up.
4. **Timing had to be fair, and one attempt had to stay official.**
  - **Problem:** If load time is counted, a player on a slow network or a slow device is penalised for time spent waiting for Wikipedia rather than time spent deciding. If replays are unrestricted, a later practice run — played with knowledge of the route — could overwrite the result of the first genuine attempt for that day.
  - **Solution:** The timer is started only after the first article has loaded, is paused while an article load is in progress, and is not advanced by a failed load, which also does not count as a click. Scoring state is kept in per-origin `localStorage`. The first finish or give-up for a date locks that day as the official attempt; any later play on the same date is marked as practice and is prevented from updating the official result, history, streak or share card. Best results are compared by fewest clicks, then fewest hints, then fastest time, so time is only a tie-breaker after clicks and hints.
    - **Considered but not chosen:** A wall-clock timer started on the first tap and run continuously through loads was rejected because it is network-dependent and therefore not comparable between players. Server-side accounts to enforce one attempt per day were rejected because they would require a backend, authentication and server-side score storage, which contradicts the static, no-backend architecture. Allowing the best result of the day to replace the first result was rejected because it encourages repeated grinding of a known route. Locking the day only on a finish, while allowing a fresh official attempt after a give-up, was rejected because a give-up could then be used to scout the route before recording an official score.

## Adding a new puzzle

1. Add an entry to `assets/puzzles.json` with `date`, `start`, `end`, `ideal`, and `blurb`. Start and end should be unrelated, so a bridge is forced, and the shortest path should be at least 3 clicks.
2. Verify a path exists with a Singapore-only BFS over main-body links (same extraction rules as the game). Record the shortest count as `ideal`.
3. Generate the distance map for that date and save it as `assets/dist-YYYY-MM-DD.json` in the `{ page: [distance, nextPage, rationale] }` format above. Every puzzle needs its own dist file; a missing file degrades hints to the generic fallback and dots to the positional gradient, with a 404 handled gracefully.
4. Play it end to end, check the hint on the start page points along a shortest path, and confirm the share dots colour correctly.
5. Commit `puzzles.json` and the new dist file together and push.

## Credit

All articles and links in the game come from Wikipedia.
