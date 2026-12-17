-- Faixas do player. `file` é a chave do objeto no R2 (ex.: media/FlashBack-90.mp3);
-- NULL = faixa só de prévia, sem áudio.
CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  file TEXT,
  category TEXT NOT NULL CHECK (category IN ('house','flashback','sertanejo')),
  bpm INTEGER,
  duration TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tracks_category ON tracks(category);

-- Limite de tentativas de login (isolates do Worker não compartilham memória).
CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts ON login_attempts(ip, ts);
