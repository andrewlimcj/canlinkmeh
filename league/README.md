# CanLinkMeh leagues — backend preparation (not deployed)

`../worker-d1-league.js` is a new file; live `worker-d1.js` is untouched.
It preserves every existing endpoint/shape and adds leagues.

## Decisions encoded
- Durations 7/14/30 only; friends leagues + rematches start tomorrow SGT.
- Normal daily only; Flip never counts. Daily rank clicks+hints, then
  clicks, time, submitted_at. Points 1st=N … last=1; missing=0;
  scores before joined_on never count (late joiners start on 0).
- Today provisional; completed days snapshot into
  `league_daily_points` on first tally after midnight, then frozen.
- Movement = rank through yesterday minus current rank; `new` for
  members who joined today / no yesterday standings.
- Finished leagues freeze (rankings for past days are closed) and
  expose winner. Creator-only rematch: same name/duration/members/
  nicknames, starts tomorrow, duplicate rematch guarded.
- Singapore League: public rolling 30-day seasons anchored
  2026-11-30, lazily created, join with nickname.
- Home: max 2 leagues total. `/league/mine` returns `homeLeagues` =
  Singapore League pinned first (if a member; join card occupies the
  slot otherwise) plus max 1 non-finished friends league, ending soonest.
- Auth: deviceId is bearer-equivalent (same trust model as rankings).
  Invite codes are 16-char / ~80-bit random. Nicknames unique per
  league case-insensitively. Board is members-only; invite preview
  exposes no member data. Rate limits in-memory: create 5/hr/IP,
  join 10/hr/IP.
- Experimental gate: set Worker var `LEAGUE_EXPERIMENTAL=1` to require
  experiments-whitelist membership for league creation and Singapore
  League joining (invite joins still work so testers can invite).
  Remove the var for public launch.

## Endpoints
- POST /league/create {deviceId,name,nickname,durationDays}
- GET /league/invite?code=
- POST /league/join {deviceId,code,nickname}
- GET /league/singapore?deviceId=
- POST /league/singapore/join {deviceId,nickname}
- GET /league/mine?deviceId=
- GET /league/board?id=&deviceId=
- POST /league/leave {deviceId,id}
- POST /league/rematch {deviceId,id}

## Manual deploy steps (Andrew)
1. Run `schema-league.sql` in D1 console / wrangler (additive only).
2. Set Worker variable `LEAGUE_EXPERIMENTAL=1` for testing.
3. Paste minified `worker-d1-league.js` over canlinkmeh-counter, Deploy.
4. Smoke-test existing /stats, /rank, then create/join/board with Daniel.
5. Public launch: remove `LEAGUE_EXPERIMENTAL` var + frontend toggle gate.

## Tests
`node league/test-worker-league.mjs` — 60 checks (40 existing D1 +
20 league), mock D1 over node:sqlite, no production access.
