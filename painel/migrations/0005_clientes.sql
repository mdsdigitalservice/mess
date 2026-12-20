-- Área do cliente: contas, acessos (pack por categoria ou VIP) e links de ativação.
CREATE TABLE IF NOT EXISTS customers (
  email TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  whatsapp TEXT NOT NULL DEFAULT '',
  pass_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS access (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL REFERENCES customers(email),
  slug TEXT NOT NULL,              -- house | flashback | sertanejo | vip
  source TEXT NOT NULL DEFAULT 'manual',
  expires_at INTEGER,              -- NULL = sem vencimento
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_access_email ON access(email, revoked);
CREATE TABLE IF NOT EXISTS customer_tokens (
  hash TEXT PRIMARY KEY,           -- SHA-256 do token (o token em si não é guardado)
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
