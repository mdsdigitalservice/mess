// Gera seed/seed.sql a partir de seed/sets-snapshot.json (cópia da /api/sets do cPanel).
// A API devolve cada seção em ordem de id DESC; inserimos na ordem inversa para o
// AUTOINCREMENT reproduzir exatamente a mesma ordem.
import fs from 'node:fs';
const snap = JSON.parse(fs.readFileSync(new URL('./sets-snapshot.json', import.meta.url), 'utf8'));
const q = (v) => (v === null || v === undefined || v === '' ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const rows = [];
for (const sec of snap.sections) {
  for (const t of [...sec.tracks].reverse()) {
    const file = t.src ? decodeURIComponent(t.src.split('/media/')[1]) : null;
    rows.push(`(${q(t.title)},${file ? q('media/' + file) : 'NULL'},${q(sec.id)},${t.bpm ?? 'NULL'},${q(t.dur)})`);
  }
}
const sql = `DELETE FROM tracks;\nDELETE FROM sqlite_sequence WHERE name='tracks';\nINSERT INTO tracks (title,file,category,bpm,duration) VALUES\n${rows.join(',\n')};\n`;
fs.writeFileSync(new URL('./seed.sql', import.meta.url), sql);
console.log(rows.length, 'faixas');
