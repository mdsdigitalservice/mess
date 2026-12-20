-- Packs vendidos em /packs: um por categoria + o acesso VIP (assinatura).
CREATE TABLE IF NOT EXISTS packs (
  slug TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'pack' CHECK (kind IN ('pack','vip')),
  category TEXT CHECK (category IN ('house','flashback','sertanejo')),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price_cents INTEGER NOT NULL DEFAULT 0,
  period TEXT NOT NULL DEFAULT 'once' CHECK (period IN ('once','month','year')),
  checkout_url TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO packs (slug, kind, category, name, description, price_cents, period, position) VALUES
 ('house','pack','house','Pack House','Todos os sets de House: do comercial ao melodic techno. Novos sets da categoria entram no pack.',9900,'once',1),
 ('flashback','pack','flashback','Pack FlashBack','Todos os sets FlashBack, dos anos 80 aos 2010. Novos sets da categoria entram no pack.',9900,'once',2),
 ('sertanejo','pack','sertanejo','Pack Sertanejo / Lambadão','Todos os sets de modão, lambadão e sertanejo. Novos sets da categoria entram no pack.',9900,'once',3),
 ('vip','vip',NULL,'Acesso VIP','Acesso a todos os packs e a tudo que for publicado depois, enquanto a assinatura estiver ativa.',0,'month',4);
