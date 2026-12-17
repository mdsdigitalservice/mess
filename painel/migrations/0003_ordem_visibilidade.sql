-- position: ordem dentro da categoria (menor = aparece primeiro). Inicial = ordem atual (id decrescente).
-- active: 1 = publicada no site, 0 = oculta (rascunho).
ALTER TABLE tracks ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tracks ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
UPDATE tracks SET position = -id;
CREATE INDEX IF NOT EXISTS idx_tracks_order ON tracks(category, position);
