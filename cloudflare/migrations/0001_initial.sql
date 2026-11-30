-- Phase 1 initial schema for Pixel Watch Recorder on Cloudflare D1 (SQLite + FTS5)

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT 'Untitled Recording',
  status TEXT NOT NULL DEFAULT 'uploading'
    CHECK (status IN ('uploading', 'transcribing', 'summarizing', 'ready', 'error')),
  consent_mode TEXT NOT NULL DEFAULT 'conversation'
    CHECK (consent_mode IN ('conversation', 'solo')),
  source TEXT NOT NULL DEFAULT 'watch'
    CHECK (source IN ('watch', 'import')),
  template TEXT NOT NULL DEFAULT 'meeting',
  language_tags TEXT NOT NULL DEFAULT '[]',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER,
  audio_deleted INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  workflow_instance_id TEXT,
  recorded_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_recorded_at ON sessions(recorded_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);

CREATE TABLE IF NOT EXISTS chunks (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  r2_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'audio/mp4',
  chunk_start_ms INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'uploaded'
    CHECK (status IN ('uploaded', 'transcribed', 'error')),
  audio_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE IF NOT EXISTS speakers (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  speaker_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  PRIMARY KEY (session_id, speaker_id)
);

CREATE TABLE IF NOT EXISTS utterances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  chunk_seq INTEGER NOT NULL,
  chunk_offset_ms INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  speaker_id TEXT NOT NULL,
  speaker_label TEXT NOT NULL,
  text TEXT NOT NULL,
  language TEXT,
  confidence REAL
);

CREATE INDEX IF NOT EXISTS idx_utterances_session_start ON utterances(session_id, start_ms);

-- FTS5 table for hybrid lexical + semantic search.
-- indexed_text stores CJK-segmented text so unicode61 tokenizes both English words and Chinese characters cleanly.
CREATE VIRTUAL TABLE IF NOT EXISTS utterances_fts USING fts5(
  indexed_text,
  speaker_label,
  session_id UNINDEXED,
  utterance_id UNINDEXED,
  start_ms UNINDEXED,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS summaries (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  template TEXT NOT NULL DEFAULT 'meeting',
  overview TEXT NOT NULL,
  key_points TEXT NOT NULL DEFAULT '[]',
  decisions TEXT NOT NULL DEFAULT '[]',
  raw_markdown TEXT NOT NULL DEFAULT '',
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS action_items (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  assignee TEXT,
  due_date TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'done', 'dismissed')),
  source_start_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_action_items_status ON action_items(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_action_items_session ON action_items(session_id);

CREATE TABLE IF NOT EXISTS daily_memories (
  date TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  highlights TEXT NOT NULL DEFAULT '[]',
  session_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vector_chunks (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  text TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_vector_chunks_session ON vector_chunks(session_id);

CREATE TABLE IF NOT EXISTS watch_tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'ingest:write',
  revoked INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES
  ('auto_delete_audio', 'false', '1970-01-01T00:00:00.000Z'),
  ('default_template', 'meeting', '1970-01-01T00:00:00.000Z'),
  ('consent_acknowledged', 'false', '1970-01-01T00:00:00.000Z'),
  ('custom_vocabulary', '[]', '1970-01-01T00:00:00.000Z');
