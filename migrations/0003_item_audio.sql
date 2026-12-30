-- ListCub Audio Voice Notes Schema Migration
-- Parallel to photos table: stores short voice recordings (<= 60s, <= 512 KiB) in D1 with cascade delete.

CREATE TABLE IF NOT EXISTS audios (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  mime TEXT NOT NULL CHECK (mime IN ('audio/mp4', 'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/wav')),
  payload BLOB NOT NULL,
  byte_count INTEGER NOT NULL CHECK (byte_count > 0 AND byte_count <= 524288),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0 AND duration_ms <= 60000),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
);
