-- CanLinkMeh leagues (additive; run once on existing canlinkmeh D1).
-- Normal daily only: league points derive from rankings WHERE mode='normal'.
CREATE TABLE IF NOT EXISTS leagues (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('friends','singapore')),
  name TEXT NOT NULL,
  invite_code TEXT UNIQUE,
  creator_id TEXT,
  duration_days INTEGER NOT NULL CHECK (duration_days IN (7,14,30)),
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rematch_of TEXT UNIQUE REFERENCES leagues(id)
);
CREATE INDEX IF NOT EXISTS leagues_ends ON leagues (ends_on, starts_on);
CREATE TABLE IF NOT EXISTS league_members (
  league_id TEXT NOT NULL REFERENCES leagues(id),
  player_id TEXT NOT NULL,
  nickname TEXT NOT NULL,
  nickname_key TEXT NOT NULL,
  emoji TEXT,
  joined_on TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (league_id, player_id),
  UNIQUE (league_id, nickname_key)
);
CREATE INDEX IF NOT EXISTS league_members_player ON league_members (player_id);
-- Server-side allowlist for the Home Singapore League join popup:
-- only the specific 9 Dec 2026 non-member finishers identified that
-- evening. Player IDs live only in D1, never in frontend code.
CREATE TABLE IF NOT EXISTS sg_home_join_prompt_allowlist (
  player_id TEXT PRIMARY KEY,
  source_date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Frozen snapshots for completed SGT days only. Today's points are
-- computed provisionally from rankings and never stored here.
CREATE TABLE IF NOT EXISTS league_daily_points (
  league_id TEXT NOT NULL REFERENCES leagues(id),
  date TEXT NOT NULL,
  player_id TEXT NOT NULL,
  daily_rank INTEGER NOT NULL,
  points INTEGER NOT NULL,
  PRIMARY KEY (league_id, date, player_id)
);
-- League route compare (experimental 20 Dec 2026, promoted 21 Dec 2026).
-- One shared Normal route per player per day; route_json holds hops with
-- capped plain-text snippets (~2 KB). Opt-out deletes rows and records
-- sharing=0. today_unlocks records an official give-up so the
-- server-side Today lock can unlock without a ranked entry.
CREATE TABLE IF NOT EXISTS shared_routes (
  date TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('normal')),
  player_id TEXT NOT NULL,
  route_json TEXT NOT NULL,
  submitted_at INTEGER NOT NULL,
  PRIMARY KEY (date, mode, player_id)
);
CREATE TABLE IF NOT EXISTS route_share_prefs (
  player_id TEXT PRIMARY KEY,
  sharing INTEGER NOT NULL CHECK (sharing IN (0, 1)),
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS today_unlocks (
  date TEXT NOT NULL,
  player_id TEXT NOT NULL,
  unlocked_at INTEGER NOT NULL,
  PRIMARY KEY (date, player_id)
);

-- Server-to-phone history sync grants (25 Dec 2026): only devices with
-- a row here (Andrew) may fetch their own ranking rows via
-- GET /rank/mine to backfill local history/streak. Player IDs live
-- only in D1, never in frontend/worker code. expires_at NULL = no expiry.
CREATE TABLE IF NOT EXISTS history_sync_grants (
  player_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
-- Temporary make-up grants (24 Dec 2026): one device may submit an
-- official score for one past date until expires_at.
CREATE TABLE IF NOT EXISTS makeup_grants (
  player_id TEXT NOT NULL,
  date TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (player_id, date)
);
