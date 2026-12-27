-- ListCub v1.0 Initial Schema Migration
-- Explicit foreign keys, CHECK constraints, and indexes per TDD §3 & §4.2

CREATE TABLE IF NOT EXISTS instance (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  auth_epoch INTEGER NOT NULL DEFAULT 1 CHECK (auth_epoch >= 1),
  public_rev INTEGER NOT NULL DEFAULT 1 CHECK (public_rev >= 1),
  default_days INTEGER CHECK (default_days IS NULL OR (default_days >= 1 AND default_days <= 3650)),
  cache_partition TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS credentials (
  kind TEXT PRIMARY KEY CHECK (kind IN ('access', 'admin', 'recovery')),
  salt TEXT,
  verifier TEXT NOT NULL,
  scheme_version INTEGER,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  privacy TEXT NOT NULL CHECK (privacy IN ('ordinary', 'private')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  round INTEGER NOT NULL DEFAULT 1 CHECK (round >= 1),
  retention_days INTEGER CHECK (retention_days IS NULL OR (retention_days >= 1 AND retention_days <= 3650)),
  modified_at INTEGER NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lists_expires_at ON lists(expires_at);
CREATE INDEX IF NOT EXISTS idx_lists_sort_order ON lists(sort_order, created_at, id);

CREATE TABLE IF NOT EXISTS list_pins (
  list_id TEXT PRIMARY KEY REFERENCES lists(id) ON DELETE CASCADE,
  salt TEXT NOT NULL,
  verifier TEXT NOT NULL,
  scheme_version INTEGER NOT NULL,
  pin_rev INTEGER NOT NULL DEFAULT 1 CHECK (pin_rev >= 1)
);

CREATE TABLE IF NOT EXISTS grants (
  digest TEXT PRIMARY KEY,
  session_hash TEXT NOT NULL REFERENCES sessions(token_hash) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('admin', 'list', 'action')),
  action TEXT,
  list_id TEXT REFERENCES lists(id) ON DELETE CASCADE,
  pin_rev INTEGER,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_grants_expires_at ON grants(expires_at);
CREATE INDEX IF NOT EXISTS idx_grants_session_hash ON grants(session_hash);

CREATE TABLE IF NOT EXISTS attempts (
  bucket TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
  window_start INTEGER NOT NULL,
  blocked_until INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_attempts_window ON attempts(window_start);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  is_untitled INTEGER NOT NULL DEFAULT 0 CHECK (is_untitled IN (0, 1)),
  note TEXT,
  unit TEXT,
  target INTEGER CHECK (target IS NULL OR target > 0),
  bought INTEGER NOT NULL DEFAULT 0 CHECK (bought >= 0),
  checked INTEGER NOT NULL DEFAULT 0 CHECK (checked IN (0, 1)),
  unavailable INTEGER NOT NULL DEFAULT 0 CHECK (unavailable IN (0, 1)),
  position INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  CHECK (
    (target IS NULL AND bought = 0)
    OR (target IS NOT NULL AND target > 0 AND bought >= 0 AND bought <= target AND checked = 0)
  ),
  CHECK (
    NOT (
      unavailable = 1
      AND ((target IS NULL AND checked = 1) OR (target IS NOT NULL AND bought = target))
    )
  )
);
CREATE INDEX IF NOT EXISTS idx_items_list_pos ON items(list_id, position, id);

CREATE TABLE IF NOT EXISTS photos (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  mime TEXT NOT NULL CHECK (mime IN ('image/webp', 'image/jpeg', 'image/png')),
  payload BLOB NOT NULL,
  byte_count INTEGER NOT NULL CHECK (byte_count > 0 AND byte_count <= 524288),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);

CREATE TABLE IF NOT EXISTS receipts (
  request_id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  accepted INTEGER NOT NULL CHECK (accepted = 1),
  committed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_receipts_committed_at ON receipts(committed_at);
