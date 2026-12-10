CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id TEXT NOT NULL,
  session_id TEXT,
  date TEXT NOT NULL,
  event TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT '',
  value REAL,
  detail TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_date_event ON events(date, event);
CREATE INDEX IF NOT EXISTS idx_events_date_session ON events(date, session_id);
CREATE TABLE IF NOT EXISTS admin_whitelist (player_id TEXT PRIMARY KEY);
