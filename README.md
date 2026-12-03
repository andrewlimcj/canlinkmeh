# CanLinkMeh

A daily Wikipedia link game. Link two unrelated Singapore words — a start and a finish — by clicking only links inside Wikipedia articles, in as few clicks as possible.

**Live:** https://canlinkmeh.fyi/
**Repo:** https://github.com/andrewlimcj/canlinkmeh

There is no minimum-click gate for the player. The joy is finishing at all, even in 20 clicks. Shortest counts (`canFinishIn`) exist only for verification and hints, and are never shown as a "Can finish in N" target in the UI.

## Architecture

Static single-page app. No build step, no framework, and no score backend.

- One file: `index.html` — markup, CSS, and JS.
- Hosting: GitHub Pages from `main`, custom domain `canlinkmeh.fyi` with **Enforce HTTPS** enabled.
- Runtime data: Wikipedia API (live) + two static JSON assets (`assets/puzzles.json`, per-date `assets/dist-*.json`).
- Analytics, history and feedback are the only non-static pieces, and they are optional: a separate Cloudflare Worker (see [Analytics and feedback](#analytics-and-feedback)). If it is down, the game is unaffected.

### Header and design

- Header: a slim sticky bar with a blue link icon and the "CanLinkMeh" wordmark on the left, and a circular "?" button on the right that opens the How to Play modal. The modal does not auto-open.
- Logo animation: a lightning animation on the wordmark plays once per page load, after an 800 ms calm hold, and takes about 2.8 s in total. It is skipped under `prefers-reduced-motion`. The settled wordmark is Can (dark) / Link (blue) / Meh (dark).
- Favicon: an inline SVG blue link icon.
- Design: warm beige `#f7f2e7`, system fonts, stacked home cards, light-only. There is no dark mode. Keep the current clean look; polish only, no redesign.
- Footer: an MRTle-style "buy me a kaya toast" link to Ko-fi (https://ko-fi.com/canlinkmeh), the live plays lines (see [Analytics and feedback](#analytics-and-feedback)), an "Our journey" link, and a GitHub icon next to "Our journey" linking to https://github.com/andrewlimcj/canlinkmeh.
- The Wikipedia credit — "All the articles and links in the game come from Wikipedia." — appears only in How to Play. There is no credit line in the home footer.

## Repo layout

```text
.
├── index.html                  # the entire game
├── worker.js                   # Cloudflare Worker: counter, history and feedback
├── README.md
└── assets/
    ├── puzzles.json            # plain array of daily puzzles (see below)
    └── dist-YYYY-MM-DD.json    # per-puzzle BFS distance map, e.g. dist-2026-11-30.json
```

## Gameplay data flow

### Puzzles

`assets/puzzles.json` is a plain JSON array — not an object wrapping the list — looked up by puzzle date, not by index. It currently holds 10 entries, 30 Nov–9 Dec 2026:

| Date | Start | Finish | Clicks |
| --- | --- | --- | --- |
| 2026-11-30 | Teh tarik | Haw Par Villa | 4 |
| 2026-12-01 | Popiah | Gardens by the Bay | 3 |
| 2026-12-02 | Laksa | Hill Street, Singapore | 4 |
| 2026-12-03 | COVID-19 | National Registration Identity Card | 4 |
| 2026-12-04 | Mama shop | NEWater | 4 |
| 2026-12-05 | Merlion | Rojak | 4 |
| 2026-12-06 | Kiasu | Karung guni | 4 |
| 2026-12-07 | Void deck | Singpass | 4 |
| 2026-12-08 | Pulau Ubin | Count On Me, Singapore | 4 |
| 2026-12-09 | Kopitiam | Yellow Ribbon Project | 4 |

Each entry has these fields:

```json
{
  "date": "2026-11-30",
  "start": "Teh tarik",
  "end": "Haw Par Villa",
  "canFinishIn": 4,
  "startBlurb": "The frothy pulled tea you order at the kopitiam.",
  "endBlurb": "The colourful theme park in Pasir Panjang full of statues and old Chinese stories.",
  "clues": { "start": "...", "end": "..." },
  "route": ["Teh tarik", "Singapore", "Public housing in Singapore", "Queenstown, Singapore", "Haw Par Villa"],
  "hintWhys": { "Singapore": "...", "Public housing in Singapore": "..." }
}
```

- `canFinishIn` is the verified shortest count. It is internal only: it is not rendered, and there is no "Can finish in N" copy in the UI.
- `startBlurb` and `endBlurb` are baked in as full sentences and shown as the first two sentences under the daily card.
- `route` is the verified shortest route, for verification only. It is never shown on a share card.
- `hintWhys` holds per-step hint wording for pages on the route.

The tutorial is not an entry in `puzzles.json`; it is defined in `index.html`. It is Kaya toast → Bubble tea, exactly 3 clicks via Singaporean cuisine → Grass jelly, verified main-body only, with no 1- or 2-click shortcut. The tutorial is free exploration on the real puzzle screen: every chip navigates and counts.

#### Difficulty rules for new puzzles

- New puzzles must be 4+ clicks. (The banked 1, 3 and 4 Dec puzzles at 3 clicks predate this rule.)
- The finish must **not** be a direct main-body link from the `Singapore` article. That check kills the most common 2-click shortcut.
- Start and finish should be unrelated, so a bridge is forced, and the pair should span different Singapore categories across days — hawker food, Singlish, HDB life, islands, MRT/transport, National Day, film and TV, festivals, history, institutions, neighbourhoods, and everyday life.
- Food starts and place/street finishes are allowed only occasionally, for variety — not every day.

#### The 2 Dec puzzle swap

The original 2 Dec puzzle, Laksa → Fort Canning Park, was replaced mid-day on 2 Dec 2026 with Laksa → Hill Street, Singapore (still 4 clicks). A one-time migration in `index.html` deletes v1 records for that date — official results, best, history entries and share cards that name the old finish — so a result recorded against Fort Canning Park does not survive as a result for the new puzzle. The dist-target guard described under [Hint system](#hint-system) is the other half of this fix.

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

Parsed HTML is kept in an in-memory cache for the session, and likely next pages are prefetched so navigation feels instant. A failed load does not count as a click and does not advance the timer (see [Scoring and state](#scoring-and-state)).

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

The target, when present on the current page, is rendered as a large green `FINISH` chip rather than a normal link. A green "— FINISH" chip also appears in the sticky gameplay bar, which is a three-column CLICKS | TIME | HINT bar with large bold numbers and small grey labels.

## Hint system

Hints are not computed at runtime. Each puzzle ships a precomputed distance map, built offline by reverse breadth-first search (BFS) from the target over Singapore-related main-body links only. Reverse BFS is used because it gives the distance **to the target** for every page in the map — exactly what a hint or a dot colour needs for a player who has wandered off-route — and because targets typically have few inbound links, so the layers stay small.

One file per puzzle date:

```text
assets/dist-2026-11-30.json
assets/dist-2026-12-01.json
...
assets/dist-2026-12-09.json
```

File format — a wrapper with the puzzle date, the target it was built for, and the map itself:

```json
{
  "date": "2026-11-30",
  "target": "Haw Par Villa",
  "dist": {
    "Teh tarik": [4, "Singapore", "Pulled milk tea, frothed by pouring it between cups..."],
    "Queenstown, Singapore": [1, "Haw Par Villa", "One of the island's oldest housing towns..."]
  }
}
```

Format per page inside `dist`:

```text
{ "<Page title>": [<distance>, <nextPage>, <rationale>] }
```

Page counts in the shipped files:

| Date | Pages |
| --- | --- |
| 2026-11-30 | 59 |
| 2026-12-01 | 138 |
| 2026-12-02 | 84 |
| 2026-12-03 | 85 |
| 2026-12-04 | 67 |
| 2026-12-05 | 50 |
| 2026-12-06 | 67 |
| 2026-12-07 | 77 |
| 2026-12-08 | 48 |
| 2026-12-09 | 79 |

Dist lookup and the target guard:

- The file is looked up by puzzle date: `assets/dist-<date>.json`. A 404 falls back gracefully — hints become generic and dots use the positional gradient.
- **Dist-target guard:** the loaded map is used only if its `target` exactly matches the current puzzle's `end`. This was added for the 2 Dec puzzle swap, so a stale dist file built for Fort Canning Park can never serve hints or dot colours for the Hill Street, Singapore puzzle.

Hint behaviour:

- Intersect the links on the current page with the dist map.
- Pick the unvisited link with the smallest `distance`.
- Print its `rationale` verbatim from the file. Do not paraphrase it in code.
- If the current page is not in the map (off-map / no dist file for that date), fall back to a generic hint.
- Hints are free: no click or time penalty. They are counted, and the count is a tie-breaker in best-result ordering and is shown on the share card.

Hint rationales — the warmer rule:

- Every non-target entry has two sentences. Sentence 1 is the entry's original description of that page. Sentence 2 is one generic "warmer" sentence, tiered by distance:
  - Far (4+): start wide — look for the big, broad pages.
  - 3: narrow in — look for smaller, more specific pages.
  - 2: getting warmer / think smaller.
  - 1: very close.
- Sentence 2 teaches the move only. It never names the target, the next step, or a place, and it never states a distance or a click count.

Distances and shortest counts are never exposed to the player as numbers. They are used internally for hints and for dot colours (see [Sharing](#sharing)).

## Scoring and state

All state is client-side, in per-origin `localStorage`. There is no account and no server-side score. Clearing site data wipes scores, and scores do not carry across origins (for example, a preview link and canlinkmeh.fyi have separate stores).

Rules:

- One scored attempt per day. The first finish **or** give-up locks the day.
- Replays after locking are practice only. They never update the official result, best, history, streak, or share card.
- Best result ordering: fewest clicks → fewest hints → fastest time.
- History and streak count official attempts only. A give-up counts toward the streak.
- History is clamped to the first puzzle date, 30 Nov 2026. No "Not played" rows are generated for earlier dates.
- Hints are free but counted (see above).

Known loophole, left open on purpose: using Hint and then Restart can leak route knowledge into a fresh attempt on an unlocked day. This is accepted; do not "fix" it by locking hints or restarts without a deliberate design decision.

Timer fairness:

- Starts only after the first article has loaded.
- Pauses during article loads.
- A failed load does not count as a click.

### Past puzzles

- A white "Past puzzles · N" button sits under the blue Play daily button on the daily card. `N` is the number of past dates.
- Tapping it opens a separate, scrollable Past puzzles page: "‹ Home" back, rows newest first, each row showing the date, start → end, the official status, and "Play in practice ›".
- Past dates only — never future dates.
- Tapping a row plays that day's puzzle as **practice only**. It is labelled practice on the play and finish screens (the finish eyebrow is all caps, e.g. `SOLVED · PRACTICE · 30 NOV`), it never updates the official result, best, history, streak, or share card, and no share card is produced on a past-practice finish — any hidden share card is cleared.

## Sharing

Two outputs, generated in `index.html`:

- On-page share card (daily finish): start → end, one distance-coloured dot per click, clicks, time, and hints. It deliberately does **not** include the route taken.
- Instagram image: a 1080×1080 PNG rendered on a `<canvas>`, with the same summary. On the Instagram image the finish word keeps its green box.
- Share cards opened from history show **no dots at all** — not the distance dots and not the fallback gradient.

Dot colours, by the landed page's distance to the target:

| Distance to target | Colour | Legend label |
| --- | --- | --- |
| 3 or more | Red `#d92b2b` | Far |
| 2 | Orange `#e8710a` | Getting closer |
| 1 | Yellow `#f0b90b` | Very close |
| 0 (target) | Green `#1a9e4b` | Target |

Notes on dots:

- Yellow is framed as "Very close" in every legend — share card, Instagram image, and in-play — not "One step away".
- The same distance colours are used for the in-play progress dots. The current page's dot pulses gently in its own colour (solid under reduced motion), and a Far / Getting closer / Very close / Target legend sits under the dots.
- Three beige placeholder dots follow the filled dots in play.
- Off-map pages (no dist entry, or no dist file) fall back to a positional gradient. The last dot is always green.

Sharing uses the Web Share API where available, with a download fallback on desktop:

```js
await navigator.share({ files: [pngFile] }); // OS share sheet
// fallback: trigger a download of the same PNG
```

> [!NOTE]
> The OS share sheet cannot be filtered to Instagram only. On Android and iOS the sheet lists every app that accepts images (Telegram, WhatsApp, Instagram, Mail, and so on), and a website has no API to whitelist one app or share directly into Instagram. The button therefore hands the PNG to the OS; posting in Instagram is a manual step from there.

## Analytics and feedback

The site itself stays static. Counts, history and feedback come from a Cloudflare Worker backed by KV.

```text
Worker:  canlinkmeh-counter
URL:     https://canlinkmeh-counter.ndrewlcj.workers.dev
Source:  worker.js
Binding: COUNTERS (KV namespace: canlinkmeh-counters)
```

```http
GET    /stats     -> { totalPlays, totalUnique, playsToday, uniqueToday, date }
GET    /history   -> { days: [{ date, plays, unique }, ...] }
POST   /play      -> records one play, returns updated stats
POST   /feedback  -> submit feedback
GET    /feedback  -> public feedback list
DELETE /feedback  -> admin only, X-Admin-Key header
```

Play counting semantics:

- One play is counted per game start.
- "Today" is a Singapore day (`Asia/Singapore`), not a UTC day.
- Daily unique player = `SHA-256(IP + Singapore date)`.
- All-time unique player = `SHA-256(IP alone)`. This is the 1 Dec 2026 dedup fix: previously the all-time hash also included the date, so a returning player was counted as a new unique player every day. Raw IPs are never stored in either case.
- The footer renders two centred lines, with all four counts bold:

```text
X plays from Y players today
X plays from Y players since launch
```

- Failure mode: if the Worker is unreachable, the stats lines stay hidden and gameplay is unaffected.

### Our journey

The footer "Our journey" link opens a live graph page fed by `GET /history`: plays and unique players per Singapore day. A milestone pill is shown at 100 / 200 / 250 / 500 / 1000 / 2000 / 5000 / 10000 plays. The public feedback section below (see next section) also lives on this page.

### Feedback

- Entry point: a floating feedback bubble, opening a sheet with a 1–5 star rating, a message, and an optional name.
- `POST /feedback` — rate-limited to 3 submissions per IP per hour. Server-side validation rejects empty or too-short messages, link spam, gibberish, and profanity; messages are capped at 500 characters and names at 50.
- `GET /feedback` — public list, newest first, up to 100 entries, with the average rating and the 5★–1★ counts. The stored timestamp (`ts`) is stripped from the public response; entries expose `id`, `rating`, `message`, `name`, and `date`.
- `DELETE /feedback?id=<id>` — requires the `X-Admin-Key` header to match the Worker secret `FEEDBACK_ADMIN_KEY`. If the secret is not set, deletes are refused with 503. The secret value is never stored in this repo.
- Public display: a "What players are saying" section on the Our journey page renders the `GET /feedback` list.

Free-tier headroom:

- Workers free tier: 100,000 requests/day.
- KV free tier: 100,000 reads/day but only 1,000 writes/day.
- Each play costs roughly 3–4 KV writes (totals, today's counts, rate-limit key, plus first-seen keys), so the free tier covers roughly 200–300 plays/day.
- Move to Workers Paid ($5/mo) if it goes viral. No game code change is needed.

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

1. Add an entry to the `assets/puzzles.json` array with `date`, `start`, `end`, `canFinishIn`, `startBlurb`, `endBlurb`, `clues` (`{start, end}`), `route`, and `hintWhys`. Start and end should be unrelated, so a bridge is forced.
2. Check the difficulty rules: the shortest path must be **4+ clicks**, and the finish must not be a direct main-body link from `Singapore`. Keep food starts and place/street finishes occasional, for variety.
3. Verify a path exists with a Singapore-only reverse BFS over main-body links (same extraction rules as the game), starting from the finish until the start is found. Record the shortest count as `canFinishIn` and the verified path as `route`.
4. Generate the distance map for that date and save it as `assets/dist-YYYY-MM-DD.json`, in the wrapper format above: `{ date, target, dist: { page: [distance, nextPage, rationale] } }`, with `target` exactly equal to the puzzle's `end` — the game discards a map whose target does not match. Apply the warmer rule to every non-target rationale: original description as sentence 1, plus one generic tiered warmer sentence as sentence 2, naming no target, next step, place, distance, or click count. Every puzzle needs its own dist file; a missing file degrades hints to the generic fallback and dots to the positional gradient, with a 404 handled gracefully.
5. Play it end to end, check the hint on the start page points along a shortest path, and confirm the share dots colour correctly.
6. Commit `puzzles.json` and the new dist file together and push.

## Credit

All articles and links in the game come from Wikipedia. This credit appears in the game only in How to Play.
