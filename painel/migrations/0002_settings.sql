-- Configurações do painel. `admin_hash` (se existir) tem prioridade sobre o segredo
-- ADMIN_PASSWORD_HASH: é onde fica a senha depois que o dono a troca pelo painel.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
