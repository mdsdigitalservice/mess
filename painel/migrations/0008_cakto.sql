CREATE TABLE cakto_products (
  ref TEXT PRIMARY KEY,
  slug TEXT NOT NULL CHECK (slug IN ('house', 'flashback', 'sertanejo', 'vip', 'vip-anual'))
);

INSERT INTO cakto_products (ref, slug) VALUES
  ('uowngkw_1510811', 'house'),
  ('3wmpvxb_1510831', 'flashback'),
  ('32jwcmc_1510835', 'sertanejo'),
  ('kog5ckd_1510844', 'vip'),
  ('3jwzuqg', 'vip-anual');

CREATE TABLE cakto_events (
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  email TEXT,
  product TEXT,
  slug TEXT,
  result TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  summary TEXT NOT NULL,
  mail_status TEXT,
  PRIMARY KEY (order_id, event_type)
);

ALTER TABLE access ADD COLUMN cakto_plan TEXT;
CREATE UNIQUE INDEX idx_access_cakto_active
  ON access(email, cakto_plan) WHERE source = 'cakto' AND revoked = 0;

-- A alternativa no painel é reconstruída com o segredo do Worker, nunca com um token em claro no D1.
CREATE TABLE activation_fallbacks (
  email TEXT PRIMARY KEY REFERENCES customers(email),
  token_hash TEXT NOT NULL REFERENCES customer_tokens(hash),
  nonce TEXT NOT NULL
);
