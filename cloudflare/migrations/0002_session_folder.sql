-- Add folder categorization ('inbox' | 'junk') for accidental or low-value recordings

ALTER TABLE sessions ADD COLUMN folder TEXT NOT NULL DEFAULT 'inbox'
  CHECK (folder IN ('inbox', 'junk'));

ALTER TABLE sessions ADD COLUMN junk_reason TEXT;

ALTER TABLE sessions ADD COLUMN folder_locked INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_sessions_folder_recorded
  ON sessions(folder, recorded_at DESC);
