// Painel + API do site Rogério Mess, rodando no mesmo Worker do site estático.
// Bindings (wrangler.jsonc): DB (D1), MEDIA (R2, bucket privado dj-rogerio-mess).
// Segredos: SESSION_SECRET, ADMIN_PASSWORD_HASH. Variável: ADMIN_USERNAME.

const CATEGORIES = ['house', 'flashback', 'sertanejo'];

// Textos fixos de cada seção — mesmos da API antiga do cPanel.
const SECTION_META = {
  house: { label: 'House', short: 'House', symbol: 'HO', blurb: 'Do comercial ao melodic techno — a espinha dorsal dos sets de pista.' },
  flashback: { label: "FlashBack's", short: 'FlashBack', symbol: 'FB', blurb: 'Dos anos 80 aos 2010 — pop, rock, tribal e dance que enchem a pista de nostalgia.' },
  sertanejo: { label: 'Sertanejo / Lambadão', short: 'Sertanejo/Lambadão', symbol: 'SE', blurb: 'Modão, lambadão e sertanejo — do raiz ao pisadinha, ao vivo e mixado.' },
};

const SESSION_COOKIE = 'mess_admin';
const CLIENT_COOKIE = 'mess_cli';
const CLIENT_SESSION_SECONDS = 30 * 24 * 60 * 60;
const MEDIA_URL_SECONDS = 6 * 60 * 60;
const SESSION_SECONDS = 8 * 60 * 60;
const PBKDF2_ITERATIONS = 100000; // máximo aceito pelo runtime do Workers
const PART_SIZE = 16 * 1024 * 1024; // tamanho fixo de cada parte do upload
const MAX_FILE_BYTES = 400 * 1024 * 1024;
const MAX_AUTH_BODY_BYTES = 8 * 1024;
const MAX_CAKTO_BODY_BYTES = 64 * 1024;
const SITE_ORIGIN = 'https://rogeriomessdj.com.br';

const enc = new TextEncoder();

/* ───────────── utilitários ───────────── */

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
};

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

async function readAuthJson(request, maxBytes = MAX_AUTH_BODY_BYTES) {
  const tooLarge = () => json({ error: 'Corpo da requisição muito grande.' }, 413);
  if (Number(request.headers.get('Content-Length')) > maxBytes) return tooLarge();
  if (!request.body) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(maxBytes);
  let length = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (length + chunk.value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return tooLarge();
      }
      bytes.set(chunk.value, length);
      length += chunk.value.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(bytes.subarray(0, length)));
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (hex) => new Uint8Array((hex.match(/../g) || []).map((h) => parseInt(h, 16)));

function b64url(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function extractTags(title) {
  return (title.match(/#(\S+)/g) || []).map((t) => t.slice(1).replace(/[^\w].*$/, '')).filter(Boolean);
}

function slugify(input) {
  const base = input
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return base || 'faixa';
}

/* ───────────── senha e sessão (Web Crypto) ───────────── */

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

// Formato: pbkdf2.<iterações>.<saltHex>.<hashHex>
async function verifyPassword(password, encoded) {
  const [scheme, iter, saltHex, hashHex] = (encoded || '').split('.');
  if (scheme !== 'pbkdf2' || !iter || !saltHex || !hashHex) return false;
  const actual = await pbkdf2(password, fromHex(saltHex), Number(iter));
  const expected = fromHex(hashHex);
  return actual.length === expected.length && crypto.subtle.timingSafeEqual(actual, expected);
}

const hmacKey = (secret, usage) => crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);

async function hmac(secret, data) {
  const key = await hmacKey(secret, 'sign');
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}

async function verifyHmac(secret, data, signature) {
  if (!secret) return false;
  try {
    const key = await hmacKey(secret, 'verify');
    return await crypto.subtle.verify('HMAC', key, b64urlDecode(signature), enc.encode(data));
  } catch {
    return false;
  }
}

async function signToken(env, claims, seconds) {
  const payload = b64url(enc.encode(JSON.stringify({ ...claims, exp: Math.floor(Date.now() / 1000) + seconds })));
  return `${payload}.${b64url(await hmac(env.SESSION_SECRET, payload))}`;
}

// Só devolve os dados se a assinatura é válida, não expirou e a audiência (aud) é a esperada.
async function verifyToken(env, token, aud) {
  if (!env.SESSION_SECRET || typeof token !== 'string') return null;
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined || !(await verifyHmac(env.SESSION_SECRET, payload, sig))) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (typeof data.sub !== 'string' || data.aud !== aud || !Number.isSafeInteger(data.exp) || data.exp <= Date.now() / 1000) return null;
    // Tokens emitidos antes da migração, sem ver, equivalem à versão 0.
    // Após o primeiro incremento, a comparação com a versão persistida os invalida.
    const ver = data.ver === undefined ? 0 : data.ver;
    return Number.isSafeInteger(ver) && ver >= 0 ? { ...data, ver } : null;
  } catch { return null; }
}

function readCookie(request, name) {
  const m = (request.headers.get('Cookie') || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}

const adminCookieFor = async (env, username, ver) =>
  sessionCookie(await signToken(env, { sub: username, aud: 'admin', ver }, SESSION_SECONDS), SESSION_SECONDS);

async function readSession(request, env) {
  const session = await verifyToken(env, readCookie(request, SESSION_COOKIE), 'admin');
  if (!session) return null;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'admin_session_version'").first();
  return session.ver === Number(row?.value ?? 0) ? session : null;
}

async function readClient(request, env) {
  const session = await verifyToken(env, readCookie(request, CLIENT_COOKIE), 'cliente');
  if (!session) return null;
  const row = await env.DB.prepare('SELECT session_version FROM customers WHERE email = ?').bind(session.sub).first();
  return row && session.ver === row.session_version ? session : null;
}

function sessionCookie(value, maxAge, name = SESSION_COOKIE) {
  return `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

/* ───────────── links assinados de áudio (expiram) ───────────── */

async function mediaSig(env, name, exp) {
  return b64url(await hmac(env.SESSION_SECRET, `media|${name}|${exp}`));
}

async function signedMediaUrl(env, origin, file) {
  const name = file.replace(/^media\//, '');
  const exp = Math.floor(Date.now() / 1000) + MEDIA_URL_SECONDS;
  return `${origin}/media/${encodeURIComponent(name)}?e=${exp}&s=${await mediaSig(env, name, exp)}`;
}

async function validMediaSig(env, name, params) {
  const exp = Number(params.get('e'));
  const sig = params.get('s') || '';
  if (!Number.isFinite(exp) || exp < Date.now() / 1000 || !sig) return false;
  return verifyHmac(env.SESSION_SECRET, `media|${name}|${exp}`, sig);
}

/* ───────────── /api/sets (público) ───────────── */

async function handleSets(request, env) {
  const { results } = await env.DB.prepare('SELECT id, title, file, category, bpm, duration FROM tracks WHERE active = 1 ORDER BY position ASC, id DESC').all();
  const origin = new URL(request.url).origin;
  const sections = (await Promise.all(CATEGORIES.map(async (cat) => {
    const rows = results.filter((r) => r.category === cat);
    if (!rows.length) return null;
    const meta = SECTION_META[cat];
    return {
      id: cat,
      ...meta,
      count: rows.length,
      tracks: await Promise.all(rows.map(async (t) => ({
        title: t.title,
        tags: extractTags(t.title),
        bpm: t.bpm,
        dur: t.duration || '',
        src: t.file ? await signedMediaUrl(env, origin, t.file) : undefined,
      }))),
    };
  }))).filter(Boolean);

  return json({ artist: 'Rogério Mess', sections }, 200, {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=60',
  });
}

/* ───────────── /api/packs (vitrine pública) ───────────── */

async function handlePacks(request, env) {
  const origin = new URL(request.url).origin;
  const { results: packs } = await env.DB.prepare("SELECT slug, kind, category, name, description, price_cents, period, checkout_url FROM packs WHERE active = 1 ORDER BY position ASC").all();
  const { results: tracks } = await env.DB.prepare('SELECT title, file, category FROM tracks WHERE active = 1 ORDER BY position ASC, id DESC').all();
  const out = await Promise.all(packs.map(async (p) => {
    const rows = p.kind === 'vip' ? tracks : tracks.filter((t) => t.category === p.category);
    const preview = rows.find((t) => t.file);
    return {
      slug: p.slug, kind: p.kind, category: p.category, name: p.name, description: p.description,
      price_cents: p.price_cents, period: p.period,
      checkout_url: p.price_cents > 0 && /^https:\/\//.test(p.checkout_url) ? p.checkout_url : '',
      count: rows.length,
      titles: rows.slice(0, 5).map((t) => t.title),
      preview: preview ? { title: preview.title, src: await signedMediaUrl(env, origin, preview.file) } : null,
    };
  }));
  return json({ packs: out }, 200, { 'Cache-Control': 'public, max-age=60' });
}

/* ───────────── /api/admin/packs (edição pelo painel) ───────────── */

async function handleAdminPacks(request, env, slug) {
  if (request.method === 'GET' && !slug) {
    const { results } = await env.DB.prepare('SELECT * FROM packs ORDER BY position ASC').all();
    return json({ packs: results });
  }
  if (request.method === 'PATCH' && slug) {
    let b; try { b = await request.json(); } catch { return json({ error: 'JSON inválido' }, 400); }
    const name = String(b.name ?? '').trim().slice(0, 80);
    const description = String(b.description ?? '').trim().slice(0, 400);
    const price = Math.round(Number(b.price_cents));
    const checkout = String(b.checkout_url ?? '').trim().slice(0, 500);
    if (!name || !Number.isFinite(price) || price < 0 || price > 10000000) return json({ error: 'Dados inválidos' }, 400);
    if (checkout && !/^https:\/\//.test(checkout)) return json({ error: 'O link de compra precisa começar com https://' }, 400);
    const r = await env.DB.prepare('UPDATE packs SET name=?, description=?, price_cents=?, checkout_url=?, active=? WHERE slug=?')
      .bind(name, description, price, checkout, b.active === false || b.active === 0 ? 0 : 1, slug).run();
    return r.meta.changes ? json({ ok: true }) : json({ error: 'Pack não encontrado' }, 404);
  }
  return json({ error: 'Método não permitido' }, 405);
}

/* ───────────── /media/:nome (R2 privado, com Range) ───────────── */

async function serveObject(request, env, key, { attachment = '' } = {}) {
  const head = request.method === 'HEAD';
  const range = head ? null : request.headers.get('Range');
  const object = head ? await env.MEDIA.head(key) : await env.MEDIA.get(key, range ? { range: request.headers } : undefined);
  if (!object) return new Response('Não encontrado', { status: 404 });

  const headers = new Headers({
    'Content-Type': 'audio/mpeg',
    'Accept-Ranges': 'bytes',
    'Cache-Control': attachment ? 'private, no-store' : 'private, max-age=3600',
    ETag: object.httpEtag,
    'Content-Disposition': attachment || 'inline',
    'X-Content-Type-Options': 'nosniff',
  });

  if (range && object.range) {
    const { offset = 0, length = object.size - offset } = object.range;
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set('Content-Length', String(length));
    return new Response(object.body, { status: 206, headers });
  }
  headers.set('Content-Length', String(object.size));
  return new Response(head ? null : object.body, { status: 200, headers });
}

async function handleMedia(request, env, name, params) {
  if (!name || name.includes('/') || name.includes('\\') || name.startsWith('.') || !/\.mp3$/i.test(name)) {
    return new Response('Não encontrado', { status: 404 });
  }
  const allowed = (await validMediaSig(env, name, params)) || (await readSession(request, env));
  if (!allowed) return new Response('Link expirado ou inválido. Recarregue a página.', { status: 403, headers: { 'Cache-Control': 'no-store' } });
  return serveObject(request, env, `media/${name}`);
}

/* ───────────── login ───────────── */

const ADMIN_VERSION_SQL = "COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'admin_session_version'), 0)";

async function adminCredentials(env) {
  const row = await env.DB.prepare(`SELECT (SELECT value FROM settings WHERE key = 'admin_hash') AS hash, ${ADMIN_VERSION_SQL} AS ver`).first();
  return { hash: row.hash || env.ADMIN_PASSWORD_HASH, ver: row.ver };
}

function bumpAdminVersion(env, ver) {
  return env.DB.prepare(`INSERT INTO settings (key, value)
    SELECT 'admin_session_version', ? WHERE ${ADMIN_VERSION_SQL} = ?
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(String(ver + 1), ver);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2.${PBKDF2_ITERATIONS}.${toHex(salt)}.${toHex(hash)}`;
}

async function reserveAttempt(env, ip, limit, account = null) {
  const now = Math.floor(Date.now() / 1000);
  const since = now - 15 * 60;
  const result = await env.DB.prepare(`WITH buckets(bucket) AS (SELECT ? UNION ALL SELECT ? WHERE ? IS NOT NULL)
    INSERT INTO login_attempts (ip, ts)
    SELECT bucket, ? FROM buckets
    WHERE NOT EXISTS (
      SELECT 1 FROM buckets AS b
      WHERE (SELECT COUNT(*) FROM login_attempts WHERE ip = b.bucket AND ts > ?) >= ?
    )`).bind(ip, account, account, now, since, limit).run();
  return result.meta.changes === (account ? 2 : 1);
}

const requestIP = (request) => request.headers.get('CF-Connecting-IP') || 'local';
const attemptsError = () => json({ error: 'Muitas tentativas. Aguarde alguns minutos.' }, 429);

function clearAttempts(env, bucket) {
  const since = Math.floor(Date.now() / 1000) - 15 * 60;
  return env.DB.prepare('DELETE FROM login_attempts WHERE ip = ? OR ts <= ?').bind(bucket, since).run();
}

async function handlePassword(request, env, session) {
  const body = await readAuthJson(request);
  if (body instanceof Response) return body;
  const current = body && typeof body.current === 'string' ? body.current : '';
  const next = body && typeof body.next === 'string' ? body.next : '';
  if (next.length < 12 || next.length > 200) return json({ error: 'A nova senha precisa ter pelo menos 12 caracteres.' }, 400);
  if (!current || current.length > 200) return json({ error: 'Informe a senha atual.' }, 400);
  const account = `p:account:${session.sub.toLowerCase()}`;
  if (!(await reserveAttempt(env, `p:ip:${requestIP(request)}`, 5, account))) return attemptsError();
  const { hash, ver } = await adminCredentials(env);
  if (session.ver !== ver) return json({ error: 'Não autenticado' }, 401);
  if (!(await verifyPassword(current, hash))) return json({ error: 'Senha atual incorreta.' }, 403);
  const [changed, version] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO settings (key, value) SELECT 'admin_hash', ? WHERE ${ADMIN_VERSION_SQL} = ?
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(await hashPassword(next), ver),
    bumpAdminVersion(env, ver),
  ]);
  if (changed.meta.changes !== 1 || version.meta.changes !== 1) return json({ error: 'Não autenticado' }, 401);
  await clearAttempts(env, account);
  return json({ ok: true }, 200, { 'Set-Cookie': await adminCookieFor(env, session.sub, ver + 1) });
}

async function handleLogin(request, env) {
  const body = await readAuthJson(request);
  if (body instanceof Response) return body;
  const username = body && typeof body.username === 'string' ? body.username : '';
  const password = body && typeof body.password === 'string' ? body.password : '';
  if (!username || !password || username.length > 100 || password.length > 200) {
    return json({ error: 'Usuário e senha são obrigatórios.' }, 400);
  }
  const ip = requestIP(request);
  if (!(await reserveAttempt(env, ip, 5))) return attemptsError();
  const { hash, ver } = await adminCredentials(env);
  if (!env.ADMIN_USERNAME || !hash || !env.SESSION_SECRET) {
    return json({ error: 'Painel ainda não configurado no servidor.' }, 500);
  }

  // Calcula os dois lados sempre, para o tempo de resposta não revelar se o usuário existe.
  const validPass = await verifyPassword(password, hash);
  const validUser = username === env.ADMIN_USERNAME;
  if (!validUser || !validPass) {
    return json({ error: 'Usuário ou senha inválidos.' }, 401);
  }
  await clearAttempts(env, ip);
  return json({ ok: true }, 200, { 'Set-Cookie': await adminCookieFor(env, username, ver) });
}

/* ───────────── faixas (autenticado) ───────────── */

// Nova faixa (ou faixa que mudou de categoria) entra no topo da categoria.
async function topPosition(env, category) {
  const row = await env.DB.prepare('SELECT COALESCE(MIN(position), 0) - 1 AS p FROM tracks WHERE category = ?').bind(category).first();
  return row.p;
}

async function removeTrack(env, track) {
  await env.DB.prepare('DELETE FROM tracks WHERE id = ?').bind(track.id).run();
  // Faixas podem compartilhar o mesmo arquivo — só apaga do R2 se mais ninguém usa.
  if (track.file) {
    const other = await env.DB.prepare('SELECT 1 FROM tracks WHERE file = ? LIMIT 1').bind(track.file).first();
    if (!other) await env.MEDIA.delete(track.file);
  }
}

async function listMedia(env) {
  const files = {};
  let cursor;
  do {
    const page = await env.MEDIA.list({ prefix: 'media/', cursor, limit: 1000 });
    for (const o of page.objects) files[o.key] = o.size;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return files;
}

async function handleMediaStatus(env) {
  return json({ files: await listMedia(env) });
}

async function handleReorder(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !CATEGORIES.includes(body.category) || !Array.isArray(body.ids)) return json({ error: 'Dados inválidos' }, 400);
  const ids = body.ids.map(Number);
  if (!ids.length || ids.some((n) => !Number.isInteger(n)) || ids.length > 1000) return json({ error: 'Lista inválida' }, 400);
  const stmt = env.DB.prepare('UPDATE tracks SET position = ? WHERE id = ? AND category = ?');
  await env.DB.batch(ids.map((id, i) => stmt.bind(i, id, body.category)));
  return json({ ok: true });
}

async function handleBulk(request, env) {
  const body = await request.json().catch(() => null);
  if (!body || !Array.isArray(body.ids) || !body.ids.length || body.ids.length > 500) return json({ error: 'Seleção inválida' }, 400);
  const ids = body.ids.map(Number);
  if (ids.some((n) => !Number.isInteger(n))) return json({ error: 'Seleção inválida' }, 400);
  const marks = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`SELECT * FROM tracks WHERE id IN (${marks})`).bind(...ids).all();

  if (body.action === 'show' || body.action === 'hide') {
    await env.DB.prepare(`UPDATE tracks SET active = ? WHERE id IN (${marks})`).bind(body.action === 'show' ? 1 : 0, ...ids).run();
  } else if (body.action === 'category') {
    if (!CATEGORIES.includes(body.category)) return json({ error: 'Categoria inválida.' }, 400);
    let pos = await topPosition(env, body.category);
    const stmt = env.DB.prepare('UPDATE tracks SET category = ?, position = ? WHERE id = ?');
    await env.DB.batch(results.map((t) => stmt.bind(body.category, pos--, t.id)));
  } else if (body.action === 'delete') {
    for (const t of results) await removeTrack(env, t);
  } else {
    return json({ error: 'Ação inválida' }, 400);
  }
  return json({ ok: true, count: results.length });
}

async function handleExport(env) {
  const { results } = await env.DB.prepare('SELECT id, title, file, category, bpm, duration, position, active, created_at FROM tracks ORDER BY category, position').all();
  return new Response(JSON.stringify({ exportedAt: new Date().toISOString(), tracks: results }, null, 2), {
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="sets-backup.json"', 'Cache-Control': 'no-store' },
  });
}

function validMeta(body, { partial }) {
  const out = {};
  if (!partial || 'title' in body) {
    const t = typeof body.title === 'string' ? body.title.trim() : '';
    if (!t || t.length > 200) return { error: 'Título inválido (1 a 200 caracteres).' };
    out.title = t;
  }
  if (!partial || 'category' in body) {
    if (!CATEGORIES.includes(body.category)) return { error: 'Categoria inválida.' };
    out.category = body.category;
  }
  if (!partial || 'bpm' in body) {
    const b = body.bpm === '' || body.bpm === undefined || body.bpm === null ? null : Number(body.bpm);
    if (b !== null && (!Number.isInteger(b) || b < 0 || b > 300)) return { error: 'BPM inválido (0 a 300).' };
    out.bpm = b;
  }
  if ('active' in body) {
    if (![0, 1, true, false].includes(body.active)) return { error: 'Valor de visibilidade inválido.' };
    out.active = body.active ? 1 : 0;
  }
  if (!partial || 'duration' in body) {
    const d = typeof body.duration === 'string' ? body.duration.trim() : '';
    if (d.length > 20) return { error: 'Duração inválida.' };
    out.duration = d || null;
  }
  return { value: out };
}

async function handleTracks(request, env, id) {
  if (request.method === 'GET' && id === null) {
    const { results } = await env.DB.prepare('SELECT id, title, file, category, bpm, duration, position, active, created_at FROM tracks ORDER BY category, position ASC, id DESC').all();
    return json({ tracks: results });
  }
  if (id === null) return json({ error: 'Método não permitido' }, 405);

  const existing = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(id).first();
  if (!existing) return json({ error: 'Faixa não encontrada' }, 404);

  if (request.method === 'PATCH') {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') return json({ error: 'Dados inválidos' }, 400);
    const { value, error } = validMeta(body, { partial: true });
    if (error) return json({ error }, 400);
    const keys = Object.keys(value);
    if (!keys.length) return json({ error: 'Nada para atualizar' }, 400);
    if (value.category && value.category !== existing.category) {
      value.position = await topPosition(env, value.category);
      keys.push('position');
    }
    // `keys` vem do validador acima (só title/category/bpm/duration), nunca direto do cliente.
    await env.DB.prepare(`UPDATE tracks SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .bind(...keys.map((k) => value[k]), id)
      .run();
    const track = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(id).first();
    return json({ track });
  }

  if (request.method === 'DELETE') {
    await removeTrack(env, existing);
    return json({ ok: true });
  }
  return json({ error: 'Método não permitido' }, 405);
}

/* ───────────── upload em partes direto no R2 ───────────── */

async function handleUpload(request, env, action, url) {
  if (action === 'start' && request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body) return json({ error: 'Dados inválidos' }, 400);
    const { value, error } = validMeta(body, { partial: false });
    if (error) return json({ error }, 400);
    const size = Number(body.size);
    if (!Number.isFinite(size) || size < 1 || size > MAX_FILE_BYTES) {
      return json({ error: `O arquivo deve ter entre 1 byte e ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)}MB.` }, 400);
    }
    if (typeof body.filename !== 'string' || !/\.mp3$/i.test(body.filename)) {
      return json({ error: 'Somente arquivos .mp3 são aceitos.' }, 400);
    }
    // Nome final sempre gerado aqui; o nome enviado pelo navegador nunca vira chave.
    const rand = toHex(crypto.getRandomValues(new Uint8Array(4)));
    const key = `media/${slugify(value.title)}-${rand}.mp3`;
    const mp = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType: 'audio/mpeg' } });
    return json({ key, uploadId: mp.uploadId, partSize: PART_SIZE });
  }

  const key = url.searchParams.get('key') || '';
  const uploadId = url.searchParams.get('uploadId') || '';
  if (!/^media\/[a-z0-9-]+\.mp3$/.test(key) || !uploadId) return json({ error: 'Parâmetros inválidos' }, 400);
  const mp = env.MEDIA.resumeMultipartUpload(key, uploadId);

  if (action === 'part' && request.method === 'PUT') {
    const n = Number(url.searchParams.get('n'));
    if (!Number.isInteger(n) || n < 1 || n > 10000) return json({ error: 'Parte inválida' }, 400);
    const data = await request.arrayBuffer();
    if (data.byteLength === 0 || data.byteLength > PART_SIZE) return json({ error: 'Tamanho de parte inválido' }, 400);
    const part = await mp.uploadPart(n, data);
    return json({ partNumber: part.partNumber, etag: part.etag });
  }

  if (action === 'abort' && request.method === 'POST') {
    await mp.abort().catch(() => {});
    return json({ ok: true });
  }

  if (action === 'complete' && request.method === 'POST') {
    const body = await request.json().catch(() => null);
    if (!body || !Array.isArray(body.parts) || !body.parts.length) return json({ error: 'Partes ausentes' }, 400);
    const { value, error } = validMeta(body, { partial: false });
    if (error) return json({ error }, 400);
    const parts = body.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) }));
    let obj;
    try { obj = await mp.complete(parts); } catch { return json({ error: 'Não foi possível concluir o upload.' }, 500); }

    // Confere os bytes iniciais: ID3 ou sincronismo de frame MPEG.
    const head = await env.MEDIA.get(key, { range: { offset: 0, length: 12 } });
    const buf = head ? new Uint8Array(await head.arrayBuffer()) : new Uint8Array();
    const looksMp3 = buf.length >= 3 && ((buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0));
    if (!looksMp3) {
      await env.MEDIA.delete(key);
      return json({ error: 'O conteúdo do arquivo não parece ser um MP3 válido.' }, 400);
    }
    try {
      const res = await env.DB.prepare('INSERT INTO tracks (title, file, category, bpm, duration, position) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(value.title, key, value.category, value.bpm, value.duration, await topPosition(env, value.category))
        .run();
      const track = await env.DB.prepare('SELECT * FROM tracks WHERE id = ?').bind(res.meta.last_row_id).first();
      return json({ track, size: obj.size }, 201);
    } catch {
      await env.MEDIA.delete(key);
      return json({ error: 'Falha ao salvar no banco de dados.' }, 500);
    }
  }
  return json({ error: 'Método não permitido' }, 405);
}

/* ───────────── área do cliente ───────────── */

const ACCESS_SLUGS = [...CATEGORIES, 'vip'];
const ACCESS_NAMES = {
  house: 'Pack House', flashback: 'Pack FlashBack', sertanejo: 'Pack Sertanejo',
  vip: 'VIP', 'vip-anual': 'VIP anual',
};
const ACTIVE_ACCESS_SQL = 'revoked = 0 AND (expires_at IS NULL OR expires_at > ?)';

function normEmail(v) {
  const e = typeof v === 'string' ? v.trim().toLowerCase() : '';
  const at = e.indexOf('@');
  if (e.length > 180 || at < 1 || at !== e.lastIndexOf('@') || e.indexOf('.', at) < at + 2 || e.endsWith('.') || e.includes(' ')) return '';
  return e;
}

async function sha256Hex(text) {
  return toHex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

// Acessos válidos agora. Vencimento e revogação valem em cada requisição.
async function activeAccess(env, email) {
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare(`SELECT id, slug, expires_at, created_at FROM access WHERE email = ? AND ${ACTIVE_ACCESS_SQL}`).bind(email, now).all();
  return results;
}

const toSec = (d) => Date.parse(String(d).replace(' ', 'T') + 'Z') / 1000;

// Opção A: VIP vê tudo (inclusive sets novos); pack vê só os sets que já existiam na data da compra.
function accessRules(rows) {
  const vip = rows.some((r) => r.slug === 'vip');
  const cutoff = {};
  for (const r of rows) if (CATEGORIES.includes(r.slug)) cutoff[r.slug] = Math.max(cutoff[r.slug] || 0, r.created_at);
  return { vip, cutoff, cats: vip ? CATEGORIES : CATEGORIES.filter((c) => c in cutoff) };
}
const canGet = (rules, t) => rules.vip || (t.category in rules.cutoff && toSec(t.created_at) <= rules.cutoff[t.category] + 60);

// Uso justo: nos primeiros 7 dias (prazo de arrependimento) o limite é menor.
const DAILY_LIMIT_FIRST_WEEK = 10;
const DAILY_LIMIT = 30;
function dailyLimit(rows) {
  const first = Math.min(...rows.map((r) => r.created_at));
  return Date.now() / 1000 - first < 7 * 86400 ? DAILY_LIMIT_FIRST_WEEK : DAILY_LIMIT;
}
async function downloadsToday(env, email) {
  const since = Math.floor(Date.now() / 1000) - 86400;
  const { results } = await env.DB.prepare('SELECT DISTINCT track_id FROM download_log WHERE email = ? AND ts > ?').bind(email, since).all();
  return results.map((r) => r.track_id);
}

async function clientCookieFor(env, email, ver) {
  return sessionCookie(await signToken(env, { sub: email, aud: 'cliente', ver }, CLIENT_SESSION_SECONDS), CLIENT_SESSION_SECONDS, CLIENT_COOKIE);
}

async function handleClientLogin(request, env) {
  const body = await readAuthJson(request);
  if (body instanceof Response) return body;
  const email = normEmail(body && body.email);
  const password = body && typeof body.password === 'string' ? body.password : '';
  if (!email || !password || password.length > 200) return json({ error: 'Informe e-mail e senha.' }, 400);
  const account = `c:account:${email}`;
  if (!(await reserveAttempt(env, `c:${requestIP(request)}`, 8, account))) return attemptsError();
  const c = await env.DB.prepare('SELECT pass_hash, session_version FROM customers WHERE email = ?').bind(email).first();
  // Sempre calcula o hash, para o tempo de resposta não revelar se o e-mail existe.
  const ok = await verifyPassword(password, c?.pass_hash || `pbkdf2.${PBKDF2_ITERATIONS}.${'00'.repeat(16)}.${'00'.repeat(32)}`);
  if (!c?.pass_hash || !ok) return json({ error: 'E-mail ou senha inválidos.' }, 401);
  await clearAttempts(env, account);
  return json({ ok: true }, 200, { 'Set-Cookie': await clientCookieFor(env, email, c.session_version) });
}

async function handleClientActivate(request, env) {
  const body = await readAuthJson(request);
  if (body instanceof Response) return body;
  const token = body && typeof body.token === 'string' ? body.token : '';
  const password = body && typeof body.password === 'string' ? body.password : '';
  if (password.length < 8 || password.length > 200) return json({ error: 'A senha precisa ter pelo menos 8 caracteres.' }, 400);
  const invalidLink = () => json({ error: 'Link inválido ou vencido. Peça um novo link.' }, 400);
  if (token.length !== 64 || !/^[a-f0-9]+$/i.test(token)) return invalidLink();
  if (!(await reserveAttempt(env, `a:${requestIP(request)}`, 8))) return attemptsError();
  const hash = await sha256Hex(token.toLowerCase());
  const activeToken = 'SELECT email FROM customer_tokens WHERE hash = ? AND used = 0 AND expires_at > ?';
  const row = await env.DB.prepare(activeToken).bind(hash, Math.floor(Date.now() / 1000)).first();
  if (!row) return invalidLink();
  const passHash = await hashPassword(password);
  const now = Math.floor(Date.now() / 1000);
  const [changed, consumed] = await env.DB.batch([
    env.DB.prepare(`UPDATE customers SET pass_hash = ?, session_version = session_version + 1
      WHERE email = (${activeToken}) RETURNING email, session_version`).bind(passHash, hash, now),
    env.DB.prepare(`UPDATE customer_tokens SET used = 1
      WHERE hash = ? AND used = 0 AND expires_at > ? AND email IN (SELECT email FROM customers)`).bind(hash, now),
    env.DB.prepare('DELETE FROM activation_fallbacks WHERE token_hash = ? AND EXISTS (SELECT 1 FROM customer_tokens WHERE hash = ? AND used = 1)').bind(hash, hash),
  ]);
  if (changed.meta.changes !== 1 || consumed.meta.changes !== 1) return invalidLink();
  const { email, session_version } = changed.results[0];
  return json({ ok: true }, 200, { 'Set-Cookie': await clientCookieFor(env, email, session_version) });
}

async function handleClientMe(request, env, session) {
  const origin = new URL(request.url).origin;
  const customer = await env.DB.prepare('SELECT email, name FROM customers WHERE email = ?').bind(session.sub).first();
  if (!customer) return json({ error: 'Não autenticado' }, 401);
  const rows = await activeAccess(env, customer.email);
  const rules = accessRules(rows);
  let tracks = [];
  if (rows.length) {
    const { results } = await env.DB.prepare('SELECT id, title, file, category, bpm, duration, created_at FROM tracks WHERE active = 1 AND file IS NOT NULL ORDER BY position ASC, id DESC').all();
    const first = await env.DB.prepare('SELECT MIN(created_at) AS d FROM tracks').first();
    const recent = Math.max(Date.now() / 1000 - 14 * 86400, toSec(first.d) + 86400); // ignora a carga inicial
    tracks = await Promise.all(results.filter((t) => canGet(rules, t)).map(async (t) => ({
      id: t.id, title: t.title, category: t.category, bpm: t.bpm, duration: t.duration || '',
      isNew: toSec(t.created_at) > recent,
      src: await signedMediaUrl(env, origin, t.file),
    })));
  }
  const used = rows.length ? (await downloadsToday(env, customer.email)).length : 0;
  const limit = rows.length ? dailyLimit(rows) : 0;
  const cats = [...new Set(tracks.map((t) => t.category))];
  const packs = new Map();
  for (const { slug, expires_at } of rows) {
    const previous = packs.get(slug);
    if (previous !== null && (previous === undefined || expires_at === null || expires_at > previous)) packs.set(slug, expires_at);
  }
  return json({ name: customer.name, email: customer.email, access: [...packs].map(([slug, expires_at]) => ({ slug, expires_at })), categories: cats.map((c) => ({ id: c, label: SECTION_META[c].short })), tracks, downloads: { used, limit } });
}

function fileNameFor(title) {
  return `${slugify(title.replace(/#/g, ' ')).slice(0, 80)}.mp3`;
}

async function handleClientDownload(request, env, session, id) {
  const rows = await activeAccess(env, session.sub);
  if (!rows.length) return json({ error: 'Seu acesso não está ativo.' }, 403);
  const t = await env.DB.prepare('SELECT id, title, file, category, created_at FROM tracks WHERE id = ? AND active = 1 AND file IS NOT NULL').bind(id).first();
  if (!t) return json({ error: 'Faixa não encontrada.' }, 404);
  if (!canGet(accessRules(rows), t)) return json({ error: 'Este set não está incluído no seu acesso. Ele faz parte do Acesso VIP.' }, 403);

  const name = fileNameFor(t.title);
  const disp = `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`;
  const limit = dailyLimit(rows);
  const limitError = () => json({ error: `Você atingiu o limite de ${limit} downloads em 24 horas. Volte amanhã para baixar mais.` }, 429);

  // Meus Sets consulta a disponibilidade com HEAD, sem reservar cota.
  if (request.method === 'HEAD') {
    const today = await downloadsToday(env, session.sub);
    if (!today.includes(t.id) && today.length >= limit) return limitError();
    return serveObject(request, env, t.file, { attachment: disp });
  }

  const range = request.headers.get('Range') || '';
  const canStart = !range || /^bytes=0-/.test(range);
  const now = Math.floor(Date.now() / 1000);
  // Cada requisição reserva uma linha própria para que uma falha paralela no R2
  // não desfaça um download bem-sucedido. Repetir a faixa mantém o carimbo original.
  const reservation = await env.DB.prepare(`WITH recent AS (
      SELECT track_id, ts FROM download_log WHERE email = ? AND ts > ?
    ), prior AS (SELECT MAX(ts) AS ts FROM recent WHERE track_id = ?)
    INSERT INTO download_log (email, track_id, ts)
    SELECT ?, ?, COALESCE(ts, ?) FROM prior
    WHERE ts IS NOT NULL OR (? AND (SELECT COUNT(DISTINCT track_id) FROM recent) < ?)`)
    .bind(session.sub, now - 86400, t.id, session.sub, t.id, now, Number(canStart), limit).run();
  if (reservation.meta.changes !== 1) {
    return canStart ? limitError() : json({ error: 'Inicie o download novamente.' }, 403);
  }

  let response;
  try {
    response = await serveObject(request, env, t.file, { attachment: disp });
  } finally {
    if (!response?.ok) {
      await env.DB.prepare('DELETE FROM download_log WHERE rowid = ?').bind(reservation.meta.last_row_id).run();
    }
  }
  return response;
}

/* ───────────── clientes e acessos (painel) ───────────── */

const epochNow = () => Math.floor(Date.now() / 1000);
const noGuard = { sql: '1', args: [] };
const normalName = (value) => typeof value === 'string' ? value.trim().slice(0, 120) : '';
const normalPhone = (value) => typeof value === 'string' ? value.replace(/\D/g, '').slice(0, 15) : '';

function upsertCustomer(env, { email, name, whatsapp, createdAt }, guard = noGuard) {
  return env.DB.prepare(`INSERT INTO customers (email, name, whatsapp, created_at)
    SELECT ?, ?, ?, ? WHERE (${guard.sql})
    ON CONFLICT(email) DO UPDATE SET
      name = COALESCE(NULLIF(excluded.name, ''), customers.name),
      whatsapp = COALESCE(NULLIF(excluded.whatsapp, ''), customers.whatsapp)`)
    .bind(email, name, whatsapp, createdAt, ...guard.args);
}

function grantAccess(env, { email, slug, plan = null, createdAt, expiresAt, cycle = 0 }, guard = noGuard) {
  const source = plan ? 'cakto' : 'manual';
  const matching = 'email = ? AND slug = ? AND source = ? AND cakto_plan IS ? AND revoked = 0';
  const matchArgs = [email, slug, source, plan];
  // Em renovações Cakto, carregue no máximo um ciclo ainda pago, sem encurtar um prazo existente.
  const expiry = cycle ? 'MAX(COALESCE(expires_at, 0), MAX(?, MIN(COALESCE(expires_at, 0), ?)) + ?)' : '?';
  const expiryArgs = cycle ? [createdAt, expiresAt, cycle] : [expiresAt];
  return [
    env.DB.prepare(`UPDATE access SET expires_at = ${expiry}, created_at = CASE WHEN ? THEN MAX(created_at, ?) ELSE created_at END
      WHERE id = (SELECT id FROM access WHERE ${matching} ORDER BY id LIMIT 1) AND (${guard.sql})`)
      .bind(...expiryArgs, Number(!!plan && !cycle), createdAt, ...matchArgs, ...guard.args),
    env.DB.prepare(`INSERT INTO access (email, slug, source, cakto_plan, expires_at, created_at)
      SELECT ?, ?, ?, ?, ?, ? WHERE (${guard.sql}) AND NOT EXISTS (SELECT 1 FROM access WHERE ${matching})`)
      .bind(...matchArgs, expiresAt, createdAt, ...guard.args, ...matchArgs),
  ];
}

const activationUrl = (token) => `${SITE_ORIGIN}/meus-sets/#ativar=${token}`;
const activationToken = async (env, nonce) => toHex(await hmac(env.SESSION_SECRET, `activation-link|${nonce}`));

async function prepareActivationLink(env, email, guard) {
  if (!env.SESSION_SECRET) throw new Error('Sessão do Worker sem configuração');
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const token = await activationToken(env, nonce);
  const hash = await sha256Hex(token);
  const expiresAt = epochNow() + 7 * 86400;
  return {
    link: activationUrl(token), hash,
    statements: [
      env.DB.prepare(`UPDATE customer_tokens SET used = 1 WHERE email = ? AND used = 0 AND (${guard.sql})`).bind(email, ...guard.args),
      env.DB.prepare(`INSERT INTO customer_tokens (hash, email, expires_at) SELECT ?, ?, ? WHERE (${guard.sql})`)
        .bind(hash, email, expiresAt, ...guard.args),
      env.DB.prepare(`INSERT INTO activation_fallbacks (email, token_hash, nonce) SELECT ?, ?, ? WHERE (${guard.sql})
        ON CONFLICT(email) DO UPDATE SET token_hash = excluded.token_hash, nonce = excluded.nonce`)
        .bind(email, hash, nonce, ...guard.args),
    ],
  };
}

async function newActivationLink(env, email, guard = noGuard) {
  const prepared = await prepareActivationLink(env, email, guard);
  const [, token] = await env.DB.batch(prepared.statements);
  return token.meta.changes === 1 ? prepared : null;
}

async function sendEmail(env, { to, subject, html, text }) {
  if (!env.RESEND_API_KEY) return { skipped: true };
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.MAIL_FROM || 'Rogério Mess <acesso@rogeriomessdj.com.br>',
        to: [to], subject, html, text, ...(env.MAIL_REPLY_TO ? { reply_to: env.MAIL_REPLY_TO } : {}),
      }),
      signal: AbortSignal.timeout(4000),
      redirect: 'error',
    });
    await response.body?.cancel().catch(() => {});
    return response.ok ? { sent: true } : { failed: true };
  } catch {
    return { failed: true };
  }
}

async function sendActivation(env, email, { link, hash }, slugs) {
  const access = [...new Set(slugs.map((slug) => ACCESS_NAMES[slug]).filter(Boolean))].join(', ');
  const summary = access ? `Seu acesso em Meus Sets: ${access}.` : 'Use este link para acessar Meus Sets.';
  const terms = `${SITE_ORIGIN}/termos/`;
  const note = `O link vale 7 dias e só pode ser usado uma vez. Você pode baixar até ${DAILY_LIMIT_FIRST_WEEK} sets por dia na primeira semana e até ${DAILY_LIMIT} por dia depois.`;
  const result = await sendEmail(env, {
    to: email, subject: 'Seu link de acesso a Meus Sets',
    text: `${summary}\n\nCriar minha senha: ${link}\n\n${note}\nTermos e uso justo: ${terms}`,
    html: `<div lang="pt-BR" style="background:#121214;color:#fff;padding:24px;font:16px/1.5 Arial,sans-serif">
      <h1>Meus Sets</h1><p>${escHtml(summary)}</p>
      <p><a style="display:inline-block;background:#b51c21;color:#fff;padding:12px 20px;border-radius:8px" href="${escHtml(link)}">Criar minha senha</a></p>
      <p>${escHtml(note)}</p><p><a style="color:#fff" href="${terms}">Termos e uso justo</a></p></div>`,
  });
  if (!result.sent) return result.skipped ? 'skipped' : 'failed';
  await env.DB.prepare('DELETE FROM activation_fallbacks WHERE token_hash = ?').bind(hash).run();
  return 'sent';
}

async function handleForgot(request, env, ctx, url) {
  const message = 'Se este e-mail tiver acesso, enviamos um link.';
  const origin = request.headers.get('Origin');
  if (!origin || origin === url.origin) {
    const body = await readAuthJson(request);
    const email = normEmail(body?.email);
    if (email) ctx.waitUntil((async () => {
      if (!(await reserveAttempt(env, `f:ip:${requestIP(request)}`, 5, `f:account:${email}`))) return;
      if (!env.RESEND_API_KEY) return;
      const rows = await activeAccess(env, email);
      if (!rows.length) return;
      const guard = {
        sql: `EXISTS (SELECT 1 FROM customers WHERE email = ?)
          AND EXISTS (SELECT 1 FROM access WHERE email = ? AND ${ACTIVE_ACCESS_SQL})`,
        args: [email, email, epochNow()],
      };
      const activation = await newActivationLink(env, email, guard);
      if (activation) await sendActivation(env, email, activation, rows.map((row) => row.slug));
    })().catch(() => console.warn('Falha ao processar recuperação de acesso.')));
  }
  return json({ message });
}

async function handleAdminCustomers(request, env) {
  if (request.method === 'GET') {
    const [{ results: cs }, { results: acc }, { results: fallback }] = await env.DB.batch([
      env.DB.prepare('SELECT email, name, whatsapp, pass_hash IS NOT NULL AS has_password, created_at FROM customers ORDER BY created_at DESC'),
      env.DB.prepare('SELECT id, email, slug, source, cakto_plan, expires_at, revoked FROM access ORDER BY id DESC'),
      env.DB.prepare(`SELECT f.email, f.nonce, t.hash FROM activation_fallbacks f
        JOIN customer_tokens t ON t.hash = f.token_hash WHERE t.used = 0 AND t.expires_at > ?`).bind(epochNow()),
    ]);
    const links = new Map();
    if (env.SESSION_SECRET) {
      for (const { email, nonce, hash } of fallback) {
        const token = await activationToken(env, nonce);
        if (await sha256Hex(token) === hash) links.set(email, activationUrl(token));
      }
    }
    return json({ customers: cs.map((c) => ({ ...c, activation_link: links.get(c.email), access: acc.filter((a) => a.email === c.email) })) });
  }
  if (request.method === 'POST') {
    const b = await request.json().catch(() => null);
    const email = normEmail(b && b.email);
    if (!email) return json({ error: 'E-mail inválido.' }, 400);
    const name = normalName(b?.name);
    const whatsapp = normalPhone(b?.whatsapp);
    const slugs = Array.isArray(b && b.slugs) ? [...new Set(b.slugs.filter((x) => ACCESS_SLUGS.includes(x)))] : [];
    const days = b?.vip_days;
    if (slugs.includes('vip') && (!Number.isInteger(days) || days < 0 || days > 3650)) {
      return json({ error: 'Duração do VIP inválida.' }, 400);
    }
    const now = epochNow();
    await env.DB.batch([
      upsertCustomer(env, { email, name, whatsapp, createdAt: now }),
      ...slugs.flatMap((slug) => grantAccess(env, {
        email, slug, createdAt: now, expiresAt: slug === 'vip' && days > 0 ? now + days * 86400 : null,
      })),
    ]);
    const c = await env.DB.prepare('SELECT pass_hash IS NOT NULL AS has_password FROM customers WHERE email = ?').bind(email).first();
    if (c.has_password) {
      if (slugs.length) {
        const summary = `Seu acesso em Meus Sets: ${slugs.map((slug) => ACCESS_NAMES[slug]).join(', ')}.`;
        await sendEmail(env, {
          to: email, subject: 'Acesso atualizado em Meus Sets',
          text: `${summary}\nAcesse ${SITE_ORIGIN}/meus-sets/ com a sua senha.`,
          html: `<p>${escHtml(summary)}</p><p><a href="${SITE_ORIGIN}/meus-sets/">Entrar em Meus Sets</a></p>`,
        });
      }
      return json({ ok: true, email, has_password: true, link: '' });
    }
    const activation = await newActivationLink(env, email, {
      sql: 'EXISTS (SELECT 1 FROM customers WHERE email = ? AND pass_hash IS NULL)', args: [email],
    });
    if (!activation) return json({ ok: true, email, has_password: true, link: '' });
    await sendActivation(env, email, activation, slugs);
    return json({ ok: true, email, has_password: false, link: activation.link });
  }
  return json({ error: 'Método não permitido' }, 405);
}

async function handleAdminCustomerLink(request, env) {
  const b = await request.json().catch(() => null);
  const email = normEmail(b && b.email);
  const c = email && await env.DB.prepare('SELECT email FROM customers WHERE email = ?').bind(email).first();
  if (!c) return json({ error: 'Cliente não encontrado.' }, 404);
  const activation = await newActivationLink(env, email);
  const rows = await activeAccess(env, email);
  await sendActivation(env, email, activation, rows.map((row) => row.slug));
  return json({ link: activation.link });
}

async function handleAdminRevoke(request, env, id) {
  if (request.method !== 'DELETE') return json({ error: 'Método não permitido' }, 405);
  const r = await env.DB.prepare('UPDATE access SET revoked = 1 WHERE id = ?').bind(id).run();
  return r.meta.changes ? json({ ok: true }) : json({ error: 'Acesso não encontrado.' }, 404);
}

/* ───────────── pagamentos Cakto ───────────── */

const CAKTO_GRANTS = ['purchase_approved', 'subscription_created', 'subscription_renewed'];
const CAKTO_REVERSALS = ['refund', 'chargeback'];
const CAKTO_DAYS = { vip: 32, 'vip-anual': 366 };
const caktoText = (value) => typeof value === 'string' ? value.trim().slice(0, 180) : '';
const caktoDate = (value) => typeof value === 'string' ? Date.parse(value) : NaN;
const caktoRef = (value) => {
  const ref = typeof value === 'string' ? value.trim() : '';
  return ref.length <= 180 && /^[a-z0-9_-]+$/i.test(ref) ? ref : '';
};
const caktoName = (value) => caktoText(value).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function checkoutRef(value) {
  try {
    const url = new URL(value);
    return url.hostname === 'pay.cakto.com.br' ? caktoRef(url.pathname.split('/')[1]) : '';
  } catch {
    return '';
  }
}

function caktoPlan(data, products) {
  const match = (fields) => {
    for (const field of fields) {
      const id = caktoRef(field).toLowerCase();
      const found = products.find((p) => p.ref === id || p.ref.split('_')[0] === id);
      if (found) return found.slug;
    }
    return '';
  };
  const offer = match([data.offer?.id, data.offer?.short_id, checkoutRef(data.offer?.url), data.offer?.name]);
  if (offer) return offer;
  const checkout = match([checkoutRef(data.checkoutUrl), data.checkout]);
  if (checkout) return checkout;
  const name = `${caktoName(data.offer?.name)} ${caktoName(data.product?.name)}`;
  const product = match([data.product?.id, data.product?.short_id, checkoutRef(data.product?.url), data.product?.name]);
  if (/\bvip\b/.test(name) && /\banual\b/.test(name) && (!product || product === 'vip')) return 'vip-anual';
  return product || [...CATEGORIES, 'vip'].find((slug) => name.includes(slug)) || '';
}

function recordCaktoEvent(env, fields, result) {
  const { orderId, event, email, product, plan, receivedAt, summary } = fields;
  return env.DB.prepare(`INSERT INTO cakto_events (order_id, event_type, email, product, slug, result, received_at, summary)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(order_id, event_type) DO NOTHING`)
    .bind(orderId, event, email || null, product || null, plan || null, result, receivedAt, summary);
}

function caktoDecision(env, fields, claim) {
  const { orderId, event } = fields;
  const key = 'order_id = ? AND event_type = ? AND result = ?';
  return {
    guard: { sql: `EXISTS (SELECT 1 FROM cakto_events WHERE ${key})`, args: [orderId, event, claim] },
    finish: (result, mailStatus = null) => env.DB.prepare(`UPDATE cakto_events SET result = ?, mail_status = ? WHERE ${key}`)
      .bind(result, mailStatus, orderId, event, claim),
    skipIf: (result, previous) => env.DB.prepare(`UPDATE cakto_events SET result = ? WHERE ${key}
      AND EXISTS (SELECT 1 FROM cakto_events WHERE order_id = ? AND result = ?)`).bind(result, orderId, event, claim, orderId, previous),
  };
}

async function grantCaktoAccess(env, fields, data) {
  const { email, plan, receivedAt } = fields;
  const paidAt = Math.floor(caktoDate(data.paidAt ?? data.createdAt) / 1000);
  if (!Number.isSafeInteger(paidAt) || paidAt <= 0 || paidAt > receivedAt + 300) {
    await recordCaktoEvent(env, fields, 'invalid_purchase_date').run();
    return false;
  }
  if (data.status && data.status !== 'paid') {
    await recordCaktoEvent(env, fields, 'unpaid_order').run();
    return false;
  }
  const cycle = (CAKTO_DAYS[plan] || 0) * 86400;
  const slug = cycle ? 'vip' : plan;
  const claim = crypto.randomUUID();
  const { guard, finish, skipIf } = caktoDecision(env, fields, claim);
  // Cakto pode emitir compra aprovada e assinatura criada para a mesma cobrança.
  const results = await env.DB.batch([
    recordCaktoEvent(env, fields, claim),
    skipIf('reversed_payment', 'reversed'),
    skipIf('duplicate_payment', 'granted'),
    upsertCustomer(env, {
      email, name: normalName(data.customer?.name), whatsapp: normalPhone(data.customer?.phone), createdAt: paidAt,
    }, guard),
    ...grantAccess(env, { email, slug, plan, createdAt: paidAt, expiresAt: cycle ? paidAt + cycle : null, cycle }, guard),
    finish('granted', 'pending'),
  ]);
  return results.at(-1).meta.changes === 1;
}

async function reverseCaktoAccess(env, fields) {
  const { email, plan, orderId, receivedAt } = fields;
  const claim = crypto.randomUUID();
  const { guard, finish, skipIf } = caktoDecision(env, fields, claim);
  const samePlan = "source = 'cakto' AND cakto_plan IS ?";
  const paidOrder = "EXISTS (SELECT 1 FROM cakto_events WHERE order_id = ? AND email = ? AND slug = ? AND result = 'granted')";
  await env.DB.batch([
    recordCaktoEvent(env, fields, claim),
    skipIf('duplicate_reversal', 'reversed'),
    env.DB.prepare(`UPDATE customers SET session_version = session_version + 1
      WHERE email = ? AND (${guard.sql}) AND ${paidOrder}
      AND EXISTS (SELECT 1 FROM access WHERE email = ? AND ${samePlan} AND ${ACTIVE_ACCESS_SQL})
      AND NOT EXISTS (SELECT 1 FROM access WHERE email = ? AND NOT (${samePlan}) AND ${ACTIVE_ACCESS_SQL})`)
      .bind(email, ...guard.args, orderId, email, plan, email, plan, receivedAt, email, plan, receivedAt),
    env.DB.prepare(`UPDATE access SET revoked = 1
      WHERE email = ? AND ${samePlan} AND revoked = 0 AND (${guard.sql}) AND ${paidOrder}`)
      .bind(email, plan, ...guard.args, orderId, email, plan),
    env.DB.prepare(`UPDATE customer_tokens SET used = 1 WHERE email = ? AND used = 0 AND (${guard.sql}) AND ${paidOrder}
      AND NOT EXISTS (SELECT 1 FROM access WHERE email = ? AND ${ACTIVE_ACCESS_SQL})`)
      .bind(email, ...guard.args, orderId, email, plan, email, receivedAt),
    finish('reversed'),
  ]);
}

async function deliverCaktoActivation(env, fields) {
  const { email, plan, orderId, event } = fields;
  let status = 'activation_failed';
  try {
    const guard = {
      sql: `EXISTS (SELECT 1 FROM customers WHERE email = ? AND pass_hash IS NULL)
        AND EXISTS (SELECT 1 FROM access WHERE email = ? AND source = 'cakto' AND cakto_plan = ? AND ${ACTIVE_ACCESS_SQL})`,
      args: [email, email, plan, epochNow()],
    };
    const activation = await newActivationLink(env, email, guard);
    status = activation ? await sendActivation(env, email, activation, [plan]) : 'not_needed';
  } catch {
    console.warn('Falha ao preparar o e-mail de acesso da Cakto.');
  }
  await env.DB.prepare('UPDATE cakto_events SET mail_status = ? WHERE order_id = ? AND event_type = ?')
    .bind(status, orderId, event).run();
}

async function processCaktoEvent(env, ctx, event, item, productList) {
  const data = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
  const receivedAt = epochNow();
  const id = caktoRef(data.id) || caktoRef(data.refId);
  const summary = JSON.stringify({
    refId: caktoRef(data.refId),
    status: caktoRef(data.status),
    productRef: caktoRef(data.product?.short_id) || caktoRef(data.product?.id),
    offerRef: caktoRef(data.offer?.id),
    amount: typeof data.amount === 'number' && Number.isFinite(data.amount) ? data.amount : null,
    currency: caktoRef(data.currency), createdAt: caktoDate(data.createdAt),
  });
  const email = normEmail(data.customer?.email || data.customerEmail);
  const product = caktoText(data.product?.name) || caktoText(data.offer?.name);
  const fields = {
    orderId: id || `no-order:${await sha256Hex(JSON.stringify([summary, email, product]))}`,
    event, receivedAt, summary, email, product, plan: '',
  };
  try {
    const products = await productList;
    if (!products) throw new Error('Mapeamento Cakto indisponível');
    fields.plan = caktoPlan(data, products.results);
    const reversal = CAKTO_REVERSALS.includes(event);
    if (reversal && id) {
      const prior = await env.DB.prepare("SELECT email, slug FROM cakto_events WHERE order_id = ? AND result = 'granted' LIMIT 1").bind(id).first();
      if (prior) {
        fields.email = prior.email;
        fields.plan = prior.slug;
      }
    }
    if (!reversal && !CAKTO_GRANTS.includes(event)) {
      await recordCaktoEvent(env, fields, 'recorded').run();
    } else if (!id || !fields.email || !fields.plan) {
      const result = !id ? 'missing_order' : !fields.email ? 'missing_email' : 'unknown_product';
      await recordCaktoEvent(env, fields, result).run();
    } else if (reversal) {
      await reverseCaktoAccess(env, fields);
    } else if (await grantCaktoAccess(env, fields, data)) {
      ctx.waitUntil(deliverCaktoActivation(env, fields).catch(() => console.warn('Falha ao registrar o envio de acesso da Cakto.')));
    }
  } catch {
    try { await recordCaktoEvent(env, fields, 'processing_failed').run(); }
    catch { console.warn('Falha ao gravar evento da Cakto.'); }
  }
}

async function handleCakto(request, env, ctx) {
  const body = await readAuthJson(request, MAX_CAKTO_BODY_BYTES);
  if (body instanceof Response) return body;
  const secret = env.CAKTO_WEBHOOK_SECRET;
  const received = body?.secret;
  if (secret && typeof received === 'string') {
    const [expected, supplied] = await Promise.all([secret, received].map((value) => crypto.subtle.digest('SHA-256', enc.encode(value))));
    if (crypto.subtle.timingSafeEqual(expected, supplied)) {
      const event = caktoRef(body.event) || 'unknown';
      const items = Array.isArray(body.data) && body.data.length ? body.data : [body.data];
      const productList = env.DB.prepare('SELECT LOWER(ref) AS ref, slug FROM cakto_products').all().catch(() => null);
      for (const item of items) await processCaktoEvent(env, ctx, event, item, productList);
      return json({ ok: true });
    }
  }
  await reserveAttempt(env, `cakto:${requestIP(request)}`, 8).catch(() => {});
  return json({ error: 'Não autorizado' }, 401);
}

/* ───────────── home com resumo dos sets no HTML (para buscadores) ───────────── */

const escHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function handleHome(request, env) {
  const res = await env.ASSETS.fetch(request);
  if (!res.ok || !(res.headers.get('Content-Type') || '').includes('text/html')) return res;
  let summary = '';
  try {
    const { results } = await env.DB.prepare('SELECT title, category FROM tracks WHERE active = 1 ORDER BY position ASC, id DESC').all();
    const parts = [];
    for (const cat of CATEGORIES) {
      const rows = results.filter((r) => r.category === cat);
      if (!rows.length) continue;
      const m = SECTION_META[cat];
      parts.push(`<h3>${escHtml(m.label)} <span>(${rows.length} ${rows.length === 1 ? 'set' : 'sets'})</span></h3><p>${escHtml(m.blurb)}</p><ul>${rows.map((r) => `<li>${escHtml(r.title)}</li>`).join('')}</ul>`);
    }
    if (parts.length) summary = `<summary>Ver a lista completa de sets (${results.length})</summary>${parts.join('')}`;
  } catch { /* sem banco: a página continua funcionando sem o resumo */ }
  const out = new HTMLRewriter().on('#sets-resumo', { element(el) { if (summary) el.setInnerContent(summary, { html: true }); } }).transform(res);
  const headers = new Headers(out.headers);
  headers.delete('ETag');
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
  headers.set('Cache-Control', 'public, max-age=60');
  return new Response(out.body, { status: out.status, headers });
}

/* ───────────── roteador ───────────── */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === 'OPTIONS' && path === '/api/sets') {
      return new Response(null, { status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' } });
    }
    if ((method === 'GET' || method === 'HEAD') && path === '/api/sets') return handleSets(request, env);
    if ((method === 'GET' || method === 'HEAD') && path === '/api/packs') return handlePacks(request, env);
    if ((method === 'GET' || method === 'HEAD') && path.startsWith('/media/')) {
      let name;
      try { name = decodeURIComponent(path.slice('/media/'.length)); } catch { return new Response('Não encontrado', { status: 404 }); }
      return handleMedia(request, env, name, url.searchParams);
    }

    if (path === '/' && (method === 'GET' || method === 'HEAD')) return handleHome(request, env);
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);

    if (path === '/api/webhook/cakto' && method === 'POST') return handleCakto(request, env, ctx);
    if (path === '/api/cliente/esqueci' && method === 'POST') return handleForgot(request, env, ctx, url);

    // Mudanças de estado só com Origin igual ao do painel (defesa contra CSRF).
    if (method !== 'GET' && method !== 'HEAD') {
      const origin = request.headers.get('Origin');
      if (origin && origin !== url.origin) return json({ error: 'Origem não permitida' }, 403);
    }

    if (path === '/api/cliente/login' && method === 'POST') return handleClientLogin(request, env);
    if (path === '/api/cliente/ativar' && method === 'POST') return handleClientActivate(request, env);
    if (path === '/api/cliente/logout' && method === 'POST') {
      const client = await readClient(request, env);
      if (client) await env.DB.prepare('UPDATE customers SET session_version = session_version + 1 WHERE email = ? AND session_version = ?').bind(client.sub, client.ver).run();
      return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0, CLIENT_COOKIE) });
    }
    if (path === '/api/cliente/me' || path.startsWith('/api/cliente/download/')) {
      const client = await readClient(request, env);
      if (!client) return json({ error: 'Não autenticado' }, 401);
      if (path === '/api/cliente/me' && method === 'GET') return handleClientMe(request, env, client);
      const d = path.match(/^\/api\/cliente\/download\/(\d+)$/);
      if (d && (method === 'GET' || method === 'HEAD')) return handleClientDownload(request, env, client, Number(d[1]));
      return json({ error: 'Não encontrado' }, 404);
    }

    if (path === '/api/login' && method === 'POST') return handleLogin(request, env);
    if (path === '/api/logout' && method === 'POST') {
      const admin = await readSession(request, env);
      if (admin) await bumpAdminVersion(env, admin.ver).run();
      return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
    }

    const session = await readSession(request, env);
    if (!session) return json({ error: 'Não autenticado' }, 401);

    if (path === '/api/me' && method === 'GET') return json({ user: session.sub });
    if (path === '/api/password' && method === 'POST') return handlePassword(request, env, session);
    if (path === '/api/tracks/reorder' && method === 'POST') return handleReorder(request, env);
    if (path === '/api/tracks/bulk' && method === 'POST') return handleBulk(request, env);
    if (path === '/api/media-status' && method === 'GET') return handleMediaStatus(env);
    if (path === '/api/export' && method === 'GET') return handleExport(env);
    if (path === '/api/admin/customers') return handleAdminCustomers(request, env);
    if (path === '/api/admin/customers/link' && method === 'POST') return handleAdminCustomerLink(request, env);
    const rv = path.match(/^\/api\/admin\/access\/(\d+)$/);
    if (rv) return handleAdminRevoke(request, env, Number(rv[1]));
    if (path === '/api/admin/packs') return handleAdminPacks(request, env, null);
    const ap = path.match(/^\/api\/admin\/packs\/([a-z-]+)$/);
    if (ap) return handleAdminPacks(request, env, ap[1]);
    if (path === '/api/tracks') return handleTracks(request, env, null);
    const t = path.match(/^\/api\/tracks\/(\d+)$/);
    if (t) return handleTracks(request, env, Number(t[1]));
    const u = path.match(/^\/api\/upload\/(start|part|complete|abort)$/);
    if (u) return handleUpload(request, env, u[1], url);

    return json({ error: 'Não encontrado' }, 404);
  },
};
