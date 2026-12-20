-- Opção A: pack = sets existentes na data da compra; VIP (mensal/anual) = tudo, inclusive novos.
-- Log de downloads para o limite diário (uso justo).
UPDATE packs SET name='Acesso VIP Mensal', price_cents=3990, period='month',
  description='Todos os packs e todos os sets novos que forem publicados, enquanto a assinatura estiver ativa. Cancele quando quiser.'
  WHERE slug='vip';
INSERT OR IGNORE INTO packs (slug, kind, category, name, description, price_cents, period, position) VALUES
 ('vip-anual','vip',NULL,'Acesso VIP Anual','O mesmo acesso do VIP mensal por 12 meses, pelo preço dos 3 packs juntos. Todos os sets novos do ano incluídos.',29700,'year',5);
UPDATE packs SET description='Os sets de House disponíveis na data da compra, para você baixar e guardar. Sets novos entram no Acesso VIP.' WHERE slug='house';
UPDATE packs SET description='Os sets FlashBack disponíveis na data da compra, dos anos 80 aos 2010. Sets novos entram no Acesso VIP.' WHERE slug='flashback';
UPDATE packs SET description='Os sets de modão, lambadão e sertanejo disponíveis na data da compra. Sets novos entram no Acesso VIP.' WHERE slug='sertanejo';
CREATE TABLE IF NOT EXISTS download_log (
  email TEXT NOT NULL,
  track_id INTEGER NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_download_log ON download_log(email, ts);
