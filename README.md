# CanLinkMeh

A daily Wikipedia link game. Link two unrelated Singapore words — a start and a finish — by clicking only links inside Wikipedia articles, in as few clicks as possible.

**Live:** https://canlinkmeh.fyi/  
**Repo:** https://github.com/andrewlimcj/canlinkmeh

There is no minimum-click gate for the player. The joy is finishing at all, even in 20 clicks. Shortest counts (`canFinishIn`) exist only for verification and hints, and are never shown as a “Can finish in N” target in the UI.

## Current live state

As of 10 December 2026:

- Daily normal puzzle plus **Flip mode** (the same pair reversed, with its own official result and ranking board; Flip unlocks after the normal daily is finished).
- Anonymous daily **rankings** for normal and Flip, from 4 December 2026.
- **Leagues**: friends leagues (7, 14 or 30 days) and the public 30-day Singapore League, launched 9 December 2026.
- **70 curated SG emoji icons** for league nicknames.
- Search bar for filtering links on the current article, on by default for everyone.
- “Did you know?” facts on article pages, distance-coloured progress/share dots, past puzzles as practice, Our Journey stats, Behind the Scenes, changelog, and player feedback.
- Backend storage is **Cloudflare D1** (migrated from KV on 9 December 2026); the site itself remains static on GitHub Pages.
- **Funnel analytics** (10 December 2026): per-journey events in D1 with an Andrew-only admin page (`#funnel`) behind a floating button above Feedback.

## Architecture

Static single-page app. No build step and no framework.

- `index.html` — markup, CSS, and JS for the whole game.
- Hosting: GitHub Pages from `main`, custom domain `canlinkmeh.fyi` with **Enforce HTTPS** enabled.
- Runtime article data: Wikipedia API (live).
- Static assets: puzzle list, per-date distance maps, Did-you-know facts, and SG emoji data (below).
- Dynamic data: a Cloudflare Worker backed by D1 for play counts, rankings, feedback, experiments whitelist, leagues, and funnel analytics events. If the Worker is down, gameplay still works; stats/rankings/leagues degrade gracefully.
- Personal state (official results, bests, history, streak, device ID, league nickname/emoji preferences) is in per-origin `localStorage`. Clearing site data wipes it; scores do not carry across origins or browsers.

### Header and design

- Header: slim sticky bar with a blue link icon and the “CanLinkMeh” wordmark on the left, and a circular “?” button on the right that opens the How to Play modal. The modal does not auto-open.
- Logo animation plays once per page load after an 800 ms calm hold, about 2.8 s total, skipped under `prefers-reduced-motion`. Settled wordmark: Can (dark) / Link (blue) / Meh (dark).
- Favicon: inline SVG blue link icon.
- Design: warm beige `#f7f2e7`, system fonts, stacked home cards, light-only, no dark mode. Keep the current clean look; polish only, no redesign.
- Footer: MRTle-style “buy me a kaya toast” link to Ko-fi (https://ko-fi.com/canlinkmeh), live plays lines, “Our journey”, then Instagram (https://instagram.com/canlinkmeh), GitHub and LinkedIn icons.
- The Wikipedia credit — “All the articles and links in the game come from Wikipedia.” — appears only in How to Play.
- API-wait states use skeleton shimmer loading; async buttons show busy states; user-facing errors are capitalised with an error icon.

## Repo layout

```text
.
├── index.html                    # the entire game
├── worker-d1-league.js           # current Cloudflare Worker source (D1 + leagues)
├── worker.js / worker-d1.js       # earlier Worker versions, kept for reference/rollback
├── d1-migration/                 # D1 schema and KV→D1 migration tooling
├── league/                       # league schema, tests, notes
├── analytics/                    # funnel events/admin schema
├── README.md
└── assets/
    ├── puzzles.json              # plain array of daily puzzles (see critical note below)
    ├── dist-YYYY-MM-DD.json      # normal-mode distance map per date
    ├── dist-YYYY-MM-DD-flip.json # Flip-mode distance map per date
    ├── dist-tutorial.json        # tutorial distance map
    ├── daily-art-YYYY-MM-DD.js   # optional themed daily-card banner (WebP data URI), one per day
    ├── did-you-know.json         # article facts, keyed by title (814 entries)
    └── sg-emoji.js               # 70 SG icons as WebP data URIs
```

Local-only files that must **not** be pushed include feedback seen-IDs and D1 backfill SQL (it contains device IDs).

## Puzzles

> [!IMPORTANT]
> The game does **not** read `assets/puzzles.json` at runtime. `index.html` embeds the puzzle list as base64 in **four places**, including `loadPuzzles()`. Any puzzle change must update `puzzles.json`, replace **all four** embedded blobs, and verify by decoding all four from the live raw file.

`assets/puzzles.json` is a plain JSON array looked up by date. It currently holds 14 entries, 30 Nov–13 Dec 2026:

| Date | Start | Finish | Clicks |
| --- | --- | --- | --- |
| 2026-11-30 | Teh tarik | Haw Par Villa | 4 |
| 2026-12-01 | Popiah | Gardens by the Bay | 3 |
| 2026-12-02 | Laksa | Hill Street, Singapore | 4 |
| 2026-12-03 | COVID-19 | National Registration Identity Card | 4 |
| 2026-12-04 | Mama shop | NEWater | 4 |
| 2026-12-05 | Gardens by the Bay | Lor mee | 4 |
| 2026-12-06 | Kiasu | Karung guni | 4 |
| 2026-12-07 | Yellow Ribbon Project | Charles & Keith | 4 |
| 2026-12-08 | Singapore Crocodile Farm | Crystal Jade | 5 |
| 2026-12-09 | Ang Mo Kio | Malay Heritage Centre | 3 |
| 2026-12-10 | Old Chang Kee | Killiney Kopitiam | 4 |
| 2026-12-11 | Science Centre Singapore | Under One Roof (Singaporean TV series) | 4 |
| 2026-12-12 | Henderson Waves | Wild Wild Wet | 4 |
| 2026-12-13 | Katong | Kit Chan | 3 |

Each entry has `date`, `start`, `end`, `canFinishIn`, `startBlurb`, `endBlurb`, `clues`, `route`, and `hintWhys`.

- `canFinishIn` is the verified shortest count, internal only; never rendered.
- `startBlurb`/`endBlurb` are full sentences shown under the daily card.
- `route` is the verified shortest route, for verification only; never shown on a share card.
- The tutorial is defined in `index.html`, not `puzzles.json`: Kaya toast → Bubble tea, exactly 3 clicks via Singaporean cuisine → Grass jelly.

### Puzzle rules

- Prefer 4 clicks; at least 3. Difficulty may vary across a slate (for example 3-4-5-4-3).
- Start and finish should be unrelated, so a bridge is forced.
- The finish must not be a direct playable link from the `Singapore` article.
- Prefer shortest routes that avoid the `Singapore` article, with via-Singapore strictly longer where possible.
- Verify shortest paths exhaustively, redirect-aware, under the exact link rules below, for both normal and Flip.
- Show new word proposals before building distance files or banking puzzles.

## Link rules

Playable links are Wikipedia **main-body links plus “See also” lists** (included live 7 December 2026):

- Counts: paragraphs, bullet/numbered lists, body tables, and See also lists.
- Does not count: navbox, infobox, sidebar, categories, references, hatnotes, captions, gallery, notes, further reading, bibliography, sources, citations, or external links.

Rejected approaches: `prop=links` and naive `<li>` extraction both count navbox links and create shortcuts that are not playable. The extractor walks parsed article HTML and filters by ancestor/container type. Note for offline tooling: a simple extractor that only excludes navbox/infobox/sidebar will overstate links from External links and similar end matter.

The target, when present on the current page, renders as a large green `FINISH` chip. Redirect aliases of the target are recognised as the finish (for example, “Crystal Jade Culinary Concept Holdings” for Crystal Jade). A green “— FINISH” chip also appears in the gameplay bar (CLICKS | TIME | HINT).

Articles are fetched live from Wikipedia (`action=parse`) with fallbacks for CORS/network differences, cached in memory for the session, with likely next pages prefetched. A failed load does not count as a click and does not advance the timer.

### Search

The search bar is the default for everyone. Scrolling morphs the bottom bar into a search pill; tapping it folds away stats/steps/target/article, leaving search, filtered links, and keyboard. The Hint pill sits inside the search field; tapping Hint exits search and opens the normal hint popup.

## Hint system and distance maps

Hints are precomputed offline by reverse breadth-first search (BFS) from the target. Reverse BFS gives the distance **to the target** for every mapped page — what hints and dot colours need when a player wanders off-route.

One file per puzzle date and mode:

```text
assets/dist-YYYY-MM-DD.json
assets/dist-YYYY-MM-DD-flip.json
assets/dist-tutorial.json
```

Format:

```json
{
  "date": "2026-11-30",
  "target": "Haw Par Villa",
  "dist": {
    "Teh tarik": [4, "Singapore", "Description plus directional bridge rationale."],
    "Queenstown, Singapore": [1, "Haw Par Villa", "Description plus directional bridge rationale."]
  }
}
```

Per page: `[distance, nextPage, rationale]`, layers 0–6.

- **Canonical start/finish titles:** races carry `startTitle`/`targetTitle` from the verified route's endpoints, never resolved from the display words alone — a display word can be a disambiguation page, not a redirect (16 Dec 2026: "Toto" vs the article "Toto (lottery)"), which silently broke win detection and Flip's start page until fixed. Display words are for the card/banner only.
- **Dist-target guard:** a loaded map is used only if its `target` matches the current target, its canonical `targetTitle`, the ideal route's final page, or the display finish has a distance-0 entry (display finishes can differ from the canonical article, e.g. Phua Chu Kang vs Phua Chu Kang Pte Ltd, Toto vs Toto (lottery)); otherwise it is ignored. A 404 falls back gracefully.
- Hint picks the unvisited playable link with the smallest distance, preferring Singapore-related candidates within one extra click (distance 0 always wins). It never suggests a visited page.
- Rationales are stored in the file (description + tailored directional bridge) and shown as-is. They must never name the target, next step, a route-leaking place, a distance, or a click count.
- If no unvisited link is in the map, the hint says the player is far off track and suggests Restart.
- Hints are free but counted. A hint never scrolls the page; only tapping “Show link” scrolls.
- Distance-1 layers are exhaustive (verified playable predecessors via backlinks; transcluded links the backlinks API misses are kept when already mapped). Backlinks must be queried for the canonical target **and each redirect alias exactly as written** — pages linking via an alias (e.g. Singapore English → “Phua Chu Kang”) appear only in the alias's backlink list, never the canonical article's; canonicalising the alias before querying silently drops them (fixed 14 Dec 2026, all banked maps re-audited). After any layer-1 change, in-map distances are relaxed along verified playable edges so no mapped page keeps a distance larger than a closer mapped destination plus one. Deeper layers are Singapore-prioritised samples with per-layer quotas (roughly 450/350/250/125/75 for layers 2–6, successor-closed), so some true deeper pages can remain off-map. All banked maps were re-expanded to layers 0–6 on 14 Dec 2026.

### Dots

Distance-coloured dots appear in play and on share cards:

| Distance | Colour | Legend |
| --- | --- | --- |
| 3 or more | Red | Far |
| 2 | Orange | Getting closer |
| 1 | Yellow | Very close |
| 0 (target) | Green | Target |

Yellow means “Very close”, not “One step away”. Unknown/off-map pages are always red. A finished run’s target dot remains green.

## Did you know?

`assets/did-you-know.json` holds 814 one-sentence facts keyed by article title, sourced from beyond each article’s intro. A small card shows the fact in the article view, keeping “Read the full article on Wikipedia” at the foot. Missing entries simply show no card.

## Scoring, Flip, and state

- Home has three views (Screen 49): brand-new players see the full headline, shortened intro, how-it-works illustration, highlighted tutorial card, daily card second, a quieter Singapore League join card and no streak/history; players who finished the tutorial but no scored normal daily yet (`canlinkmeh:tutorial-completed:v1`, set on tutorial win; pre-flag finishes left no record, so they see the new-player view until they finish it again) get a compact "Tutorial done | Daily not played | Streak starts today" status row, the daily card first, a "Tutorial completed ✓ · Replay" link, the intro/how-it-works compact below the daily, the quieter Singapore League join card and no streak/history; after one scored normal daily, Home drops the large intro/tutorial card and tutorial replay link for a compact Done/Flip/streak status row, with daily/leagues/streak/history card designs unchanged. View switching emits no funnel events — `home_view` still fires once in `show("home")` (checked by `analytics/screen49-funnel-check.mjs`).
- One scored attempt per day per mode. Replays and past puzzles are practice only and never update official result, best, history, streak, or share card.
- There is no Give up button (removed 7 December 2026). Play bar: Home / Hint, with Restart full-width below. Players who had given up that day before removal were unlocked to play an official attempt.
- Personal best ordering: fewest clicks → fewest hints → fastest time.
- History/streak count official attempts only, clamped to 30 Nov 2026. Streak is normal-daily only; a completed Flip shows as an orange history row without double-counting.
- Flip unlocks after the normal daily is finished. Flip has separate official/best state and ranking board. Past flips are practice only.
- Timer starts after the first article loads, pauses during loads, and does not advance on a failed load.
- Known accepted loophole: Hint then Restart can leak route knowledge into a fresh attempt on an unlocked day. Do not “fix” without a deliberate design decision.

### Past puzzles

White “Past puzzles · N” button under Play daily opens a scrollable page (newest first; date, start → end, official status, “Play in practice ›”). Flip has its own orange-themed past-puzzles page. Hash routes include `#past-puzzles` and `#past-flip-puzzles`.

## Rankings

Anonymous official daily finishes only, from 4 December 2026 (earlier days show “Rankings not available”).

- Score = clicks + hints, lowest wins. Ties: fewest clicks, then fastest time, then earliest submission.
- Separate normal and Flip boards.
- Identity is a fixed device ID in `localStorage`; IP is used only for rate limiting / old-version fallback.
- Today’s rank is live and refetched; past days are frozen.
- Worker guard: `POST /rank` rejects clicks below that date/mode’s verified minimum (`RANK_MIN_CLICKS` in `worker-d1-league.js` — add each new puzzle’s normal + Flip minima when banking) and times under 2 seconds per click. No route proof, so a plausible at-minimum fake still passes.
- Reset hack (7 Dec 2026): if today's server rank for a mode is confirmed absent on a successful rank fetch and a finished local attempt for today/mode is at least 5 minutes old, that mode's local official/best/gave-up records and history entry are cleared so the day can be replayed officially (normal and Flip independent; past days, device and league state untouched). This also covers a stale cached page played across a puzzle swap, where today's local attempt names the old pair — deleting the server rank then having the player close/reopen the tab resets them. No URL parameter is involved.
- Ranking pill sits inside the green result box on the stats line; history rows have their own pills.

## Leagues

Launched publicly 9 December 2026. **Normal daily only — Flip does not count**, and the UX says so.

- Create a friends league for **7, 14 or 30 days** (no ongoing leagues; a league must end). New friends leagues and rematches start the next day so everyone gets a full first day.
- Share an invite link (`canlinkmeh.fyi/#join=CODE`); friends join by picking a nickname and a compulsory SG emoji. Someone already in the league who opens the link sees already-member wording and a View league board button, not the join page.
- Public **Singapore League**: 30-day rounds; current round Day 1 was 9 Dec 2026, ending 7 Jan 2027. A finish-screen popup prompts non-members to join (including after practice finishes; Flip/tutorial excluded), and the Home join popup shows to non-members on Home until they join (dismissal lasts that visit only). Members of an active league who have not finished today's scored normal daily instead get a concise “Earn league points today” Home popup on every Home load until they finish it (Play starts today's daily; Not today / × / backdrop / Escape only close that instance, so it returns on the next Home load). One fresh membership check decides between the two, so exactly one automatic popup shows per Home load; if membership cannot be confirmed, neither shows. What’s new is opened from the header changelog button.
- Nicknames are unique within each league (case-insensitive), 2–20 chars, letters/numbers/spaces/`_`/`-` only, validated in frontend and Worker. Nickname and emoji are remembered and prefilled across leagues.
- Daily league rank uses the global score (clicks + hints, lowest wins; ties fewest clicks, then fastest time). Points by daily rank: 1st = N (players that day), 2nd = N−1, down to 1 for last; missing the day = 0. Highest total wins.
- Late joining is allowed and starts at 0. A normal daily played before or after joining on the join day counts; scores before the join date do not.
- **Overall excludes today** (standings/points/movement frozen through yesterday; Day 1 Overall is all zero). Overall rows show days played and daily wins; tied points are separated by daily wins, then nickname. The Today tab shows provisional points, with a prominent “Today is provisional — points freeze at midnight.” note and a “Not played yet today” divider. Completed days freeze into `league_daily_points`.
- Movement versus the previous completed day: green ▲, red ▼, grey —, NEW for brand-new joiners. The points-added animation replays on every Overall visit that day.
- Home always shows the Singapore League card pinned first (join card if not a member), plus at most 1 friends league ending soonest (max 2 total), “All your leagues · N” and “Create a league”. There is no join-with-a-link button.
- Finished leagues freeze standings, declare a winner, and become archives. Only the creator sees Rematch (same name/duration/members, everyone back to 0, starts next day).
- Leave league has double confirmation; leaving deletes membership and frozen points, and rejoining starts clean.
- Hash routes: `#leagues`, `#create-league`, `#singapore-league`, `#league/<id>`, `#join=CODE`.

### SG emoji icons

70 curated icons, compulsory when joining/creating (no None option), shown behind the nickname on boards and league lists. Categories:

- **Food & Drinks (31)** — kaya toast, kopi, teh tarik, teh c siew dai, laksa, chicken rice, chilli crab, satay, ice kachang, durian, bubble tea, curry puff, prata, bak kut teh, carrot cake, Hokkien mee, rojak, nasi lemak, Milo dinosaur, bandung, ang ku kueh, tutu kueh, Hup Seng crackers, Mamee snack, Yakult, jiu chen gao, iced gem biscuits, White Rabbit candy, ice cream wafer, Michael Jackson drink, mommom sweet
- **Places (16)** — Merlion, Marina Bay Sands, Supertree, HDB block, Singapore Flyer, Chinatown lantern, Esplanade, ArtScience Museum, Jewel Changi waterfall, Henderson Waves, Haw Par Villa tiger, Raffles Hotel, Kampong Glam dome, Little India temple, dragon playground, mama shop
- **Culture (16)** — Singapore flag, lion, palm tree, kopitiam stool, void-deck table, tissue packet, red packet, orchid, otter, Singapore passport, CDC voucher, lion dance, SAF helmet, field pack, camo uniform, country flag eraser
- **Transport (7)** — MRT train, Sentosa cable car, bumboat, EZ-Link card, double-decker bus, ERP gantry, bus stop

Icons are raster artwork (not SVG). Live they are served as transparent WebP data URIs from `assets/sg-emoji.js` (`window.SG_EMOJI_DATA` maps icon ID → data URI; the game inserts an `<img>`). Clicking an icon in the picker selects it and briefly shows its name. The icon can be changed later via a Change emoji popup (finished leagues are frozen). The Worker validates icon IDs against the allowed set.

## Sharing

- On-page share card: start → end, one distance-coloured dot per click, clicks, time, hints, and rank line for daily finishes. Never the route.
- Instagram image: 1080×1080 PNG on canvas; finish word keeps its green box.
- Web Share API where available, download fallback otherwise. The OS share sheet cannot be filtered to Instagram only; a website has no API to whitelist one app.

## Worker, D1, and API

```text
Worker:  canlinkmeh-counter
URL:     https://canlinkmeh-counter.ndrewlcj.workers.dev
Source:  worker-d1-league.js
Binding: DB (Cloudflare D1 database: canlinkmeh)
```

Storage moved from Cloudflare KV to D1 on 9 December 2026 after KV free-tier write limits (1,000 writes/day) began to bite. D1 free tier allows 100,000 rows written/day and 5M rows read/day, with the same Worker URLs and response shapes, so no frontend change was needed. Rate limits are in-memory per Worker isolate (best-effort); duplicate ranks are blocked by primary key.

D1 tables: `totals`, `daily_stats`, `players`, `daily_players`, `rankings`, `feedback`, `experiments_whitelist`, `leagues`, `league_members`, `league_daily_points`, `events`, `admin_whitelist`.

Main endpoints:

```http
GET  /stats                 -> { totalPlays, totalUnique, playsToday, uniqueToday, date }
GET  /history               -> { days: [{ date, plays, unique }, ...] }
POST /play                  -> records one play, returns updated stats
POST /rank                  -> submit official daily score (mode=normal|flip)
GET  /rank                  -> ranking board / rank lookup
POST /feedback              -> submit feedback
GET  /feedback              -> public feedback list
POST /league/create         -> create friends league
GET  /league/invite?code=   -> invite preview (joined flag if deviceId is a member)
POST /league/join           -> join by invite code
GET  /league/singapore      -> Singapore League status for device
POST /league/singapore/join -> join Singapore League
GET  /league/mine           -> my leagues (+ homeLeagues: max 2 total — Singapore League pinned + 1 friends league ending soonest)
GET  /league/board          -> Overall/Today board (members only)
POST /league/rematch        -> creator-only rematch of a finished league
POST /league/leave          -> leave a league
POST /league/emoji          -> change SG emoji (not on finished leagues)
POST /event                 -> funnel event (see event list below)
GET  /admin/check           -> Andrew-only admin check by deviceId
GET  /admin/funnel          -> funnel analytics (admin_whitelist only)
```

### Funnel analytics

Events are stored in D1 `events` (`device_id`, `session_id`, Singapore `date`, `event`, `mode`, `value`, `detail`, `ts`; schema in `analytics/schema.sql`). Tracking is fire-and-forget and never blocks gameplay.

- **Journey ID:** each event carries a per-journey `session_id`, minted at Home and carried through `play_start` / `first_click` / `second_click` / `hint_used` / `restart` / `finish`. Refreshing Home keeps the same ID (sessionStorage, no recount); Restart stays in the same journey; returning Home after a play or tapping Play again mints a fresh ID, so a second play the same day is a second journey.
- **Counting:** Home journeys first branch into outcomes counted once per journey by priority Normal > Flip > Practice > Tutorial > Started nothing (`homeOutcomes` in `GET /admin/funnel`, so a tutorial-then-normal journey counts as Normal and outcomes sum to total Home journeys); the Normal Daily funnel below that is journey-linked/sequential from same-journey `play_start` with `mode=normal` → normal `first_click` → normal `second_click` → normal `finish`, with stage percentages and the biggest-leak insight measured within Normal Daily only, so choosing Practice/Tutorial is not shown as Normal drop-off and a normal start with no `home_view` is excluded. Legacy rows without a `session_id` fall back to per-device-per-day journey keys. Started-nothing journeys are broken down once by priority already finished today > checked rankings/league (including joining) > dismissed a Home popup (Singapore League join or league-points) > new player > returning quick exit (≤10s) > returning stayed (>10s) > no exit recorded, with new/returning, exit coverage and median Home duration shown; already-finished is inferred historically from a same-day normal ranking or earlier normal finish, while popup-dismiss, league-board, finished-today flag and Home-exit signals start 11 Dec 2026, so earlier journeys may fall into no exit recorded. Unique players (distinct devices, all events) is shown separately as a KPI. Normal start→finish (linked finishes / linked starts) and median finish time are normal-only; hints/restarts per game use normal games and normal-mode hint/restart events; Flip play rate is linked normal finishers whose device recorded `flip_play` on the same Singapore date (any journey, once per finisher) over linked normal finishers; the 7-day trend is the same linked Normal Daily definition grouped by home-view date, hiding pre-tracking days before the partial 10 Dec 2026 reset. The average-plays-per-hour graph is all modes and is labelled as such.
- **Core funnel events:** `home_view` → `play_start` → `first_click` → `second_click` → `finish` (finish carries elapsed seconds in `value`, used for median normal finish time). A daily practice replay is tracked as `mode=practice` for `play_start`, matching its click/finish events.
- **Standalone events** (shown as “Also happening” cards, not funnel steps): `hint_used`, `restart`, `share_click`, `league_join`, `tutorial_start`, `tutorial_finish`, `flip_unlock`, `flip_play`, `league_create`, `invite_share`, `ranking_view`, `emoji_change`, `sg_home_popup_dismissed`, `league_points_popup_dismissed` (Not today / × / backdrop / Escape on the league-points popup; Play is captured by `play_start`), `league_board_view`, `home_exit` (first Home stint seconds in `value`, destination in `detail`; `home_view` detail is `finished_today` / `not_finished_today`). Modes distinguish normal / Flip / practice / tutorial where relevant.
- **Emoji tracking:** `league_join`, `league_create`, and `emoji_change` record the selected SG emoji ID in `events.detail` (validated against the allowed icon set); the admin page shows the top 10 selected SG emoji for the chosen range.
- **New players through tutorial:** devices are grouped by first tracked `home_view` since the 10 December 2026 funnel reset; a device only counts as new if it has no earlier counted play (`daily_players`), ranking or league membership before that Home view. The admin card shows first tracked Home, prior players excluded, and what percentage of the remaining new devices started and finished the tutorial by the range end.
- **Primary cohort retention (first normal-daily start):** the admin table counts Fri 11 December 2026 as the first cohort day (the 10 December partial/reset row is not shown) and shows cohorts from the last 14 days ending at the selected end date, independent of the funnel range, with empty cohorts hidden. Cohorts are grouped by first tracked normal-daily `play_start`; start, not finish, is the cohort event so players who tried but did not finish are not dropped by survivorship bias. The table columns are **Cohort**, **New players**, **D1**, **D3**, **D5** and **D7** — no first-start or prior-player breakdown is shown, but New players still excludes devices with earlier counted play, a ranking or league membership before that start and is the denominator. D1/D3/D5/D7 headline retention is the share who started the normal daily again exactly 1 / 3 / 5 / 7 days later, with returned Home that day shown in small text. Checkpoints not yet arrived show “—”, not 0%; a checkpoint falling today is provisional.
- **Admin page:** `#funnel`, reached via a floating warm-amber-on-navy funnel button above the Feedback bubble, visible only to Andrew's device (`admin_whitelist` table; `GET /admin/check` gates the button and `GET /admin/funnel` returns 403 for anyone else). It offers a date picker plus Today / Yesterday / Last 7 days / Last 30 days presets, KPI cards (unique players, normal start→finish rate, median normal finish time), a “What happened after Home” outcome branch, the linked normal-daily funnel with conversion/drop-off and biggest-leak insight, a 24-hour graph of average plays per hour across all modes (Singapore time) for the selected range (each hour bar is a tap target that selects the hour and reveals its average and total play-start journeys; the peak hour starts selected), a first-normal-start cohort retention table, standalone-event cards, top SG emoji, and a 7-day normal starts/finishes trend.

Admin endpoints require the `X-Admin-Key` header matching a Worker secret; secret values are never stored in this repo. Play counting: one play per game start; “today” is a Singapore day. Footer lines:

```text
X plays from Y players today
X plays from Y players since launch
```

Our Journey graphs plays/unique players per Singapore day from `GET /history`, with milestone pills and the public feedback list. Behind the Scenes (“How the hints and dots work”) explains reverse BFS in plain language.

Feedback: floating bubble, 1–5 stars, message, optional name; rate-limited and validated server-side; public list newest first with average and star counts.

## Deployment

GitHub Pages deploys from `main`. Expect a lag of a few minutes after a push before the live site changes; verify by comparing live MD5 with staging rather than trusting a cached page. Never advise clearing site data for cache issues — scores and league state live in `localStorage`; close/reopen the tab instead.

Stale-page guard (13 Dec 2026): on load, on returning to Home, on tab re-show, on bfcache restore, and again when the player taps Play today's puzzle (normal or Flip, including the league-points popup, league card and tutorial-finish Play buttons), the game fetches `assets/puzzles.json` with a cache-busting query and `cache: "no-store"`, and compares today's pair with the embedded one. A mismatch (tab left open overnight or restored from cache after a swap) triggers one guarded reload with a `?fresh=` query — the attempt is recorded in `sessionStorage` by pair signature so it cannot loop — and if the reloaded page still disagrees, the fresh list is applied in place. A Play tap that finds a mismatch never starts a game and consumes no attempt/click: after the reload (or in-place correction) the player taps Play again on the corrected puzzle. The Play button shows a busy "Checking today's puzzle…" state during the check (3s timeout); a match, a failed/offline check, or an embedded list newer than the fetched file starts the embedded puzzle, so the check never blocks play. It never interrupts an active game and never touches `localStorage`.

Custom domain DNS (DNS only, no proxy):

```text
canlinkmeh.fyi        A      185.199.108.153
canlinkmeh.fyi        A      185.199.109.153
canlinkmeh.fyi        A      185.199.110.153
canlinkmeh.fyi        A      185.199.111.153
www.canlinkmeh.fyi    CNAME  andrewlimcj.github.io
```

The Worker is deployed separately from Pages. Changing one does not require redeploying the other. Preserve the `DB` D1 binding and secret bindings when deploying the Worker.

## Daily art

The daily card can carry a themed illustration banner across its top, one image per day. It is decoration only — the card layout, words and Play button never change, and days without art simply show the plain card.

- **File convention:** `assets/daily-art-YYYY-MM-DD.js`, dated by the puzzle's own date, assigning a WebP data URI to `window.CANLINKMEH_DAILY_ART["YYYY-MM-DD"]` (text-only storage, like the SG emoji, because the push tooling cannot carry binary files). The game loads that file on demand and shows the banner only if the image loads; no code or manifest change is needed to add a day's art. The Flip face mirrors the same image so the visual journey reverses with the words.
- **Format:** wide banner, 3:1 (1170×390 works well), WebP, ideally under ~60 KB. The card cover-crops to 3:1 centred, so keep the start subject left, finish subject right, centre calm, and important elements away from the edges. No text in the image — the words sit below it on plain white.
- **Generating one (Gemini prompt):** "Create a wide, flat vector-style illustration banner for a Singapore daily word puzzle game called CanLinkMeh. Today's pair: START: [start word], FINISH: [finish word]. Show a visual journey from the start word on the left to the finish word on the right, connected by a subtle dotted path with small coloured dots in black, red, orange, yellow and green. [One specific direction line describing the two scenes.] Style: warm cream/beige background (#f7f2e7), clean flat illustration, soft shadows, rounded shapes, Singapore-inspired details, friendly polished mobile-game look, wide 3:1 banner for the top of a mobile card, centre and lower area calm and uncluttered. Avoid text, letters, numbers, logos, watermarks, photorealism, busy backgrounds, dark or neon colours, signage, and anything that reveals a route or solution between the two words."
- **Reveal is deterministic (13 Dec 2026 fix):** today is applied once (never the fallback pair first, no placeholder words in initial HTML), same-date re-applies are no-ops, the skeleton minimum (650ms) is anchored to its first paint, the image decodes under the opaque skeleton, then the skeleton fades over 460ms. Cache timing must not change the sequence.
- **Workflow:** generate, resize/convert to 1170×390 WebP (quality ~80), base64-encode it into the dated `.js` file as above, push, and verify the live file. First art: 12 Dec 2026, Henderson Waves → Wild Wild Wet.

## Adding a new puzzle

1. Propose the pair first. Verify normal and Flip shortest paths exhaustively, redirect-aware, under main-body + See also rules. Record `canFinishIn` and `route`.
2. Add the entry to `assets/puzzles.json` **and** replace all four base64 puzzle blobs in `index.html`.
3. Build `assets/dist-YYYY-MM-DD.json` and `assets/dist-YYYY-MM-DD-flip.json` (wrapper `{date, target, dist}`, layers 0–6, tailored leak-clean bridges, every next step playable exactly one closer, alias finish chips recognised).
4. Scan new distance-map titles for Did-you-know coverage.
5. Play both modes end to end; check hints, dots, and finish aliases.
6. Push, then verify live files match staging (MD5) and all four live blobs decode to the new list.

## Credit

All articles and links in the game come from Wikipedia. This credit appears in the game only in How to Play.

- **Namespace redirects / stale code (16 Dec 2026):** a main-namespace link can redirect into a non-article namespace (e.g. "List of Chinese people" → Category:Lists of Chinese people, a dead end reached after 30 hint-following clicks). Landing on a known non-article namespace now bounces back to the previous article and the tap does not count; article titles containing a colon (e.g. "Ah Boys to Men 3: Frogmen") are playable. The same evening a player on a pre-fix tab still could not finish on Toto (lottery) at 8:40pm — the pair-signature stale check cannot see code-only fixes, so `APP_VERSION` in index.html + `assets/app-version.json` must be bumped together on every must-pick-up fix; old tabs then reload once (never mid-game). Tabs opened before this check existed still need one manual close/reopen.
