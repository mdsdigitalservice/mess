import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes, pbkdf2Sync } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(tmpdir());
const fixture = await mkdtemp(join(root, 'mess-cakto-'));
const secret = randomBytes(32).toString('hex');
const sessionSecret = randomBytes(32).toString('hex');
const adminPassword = randomBytes(20).toString('hex');
const salt = randomBytes(16);
const hash = ['pbkdf2', 100000, salt.toString('hex'), pbkdf2Sync(adminPassword, salt, 100000, 32, 'sha256').toString('hex')].join('.');
const endpoint = '/api/webhook/cakto';
const second = 86400;
let dev;
let logs = '';

const entry = `import worker from './worker.js';
import migrations from './migrations.json';
export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/__fixture/seed' && request.method === 'POST') {
      for (const migration of migrations) {
        await env.DB.batch(migration.map((sql) => env.DB.prepare(sql)));
      }
      return Response.json({ ok: true });
    }
    if (path === '/__fixture/state') {
      const queries = ['SELECT * FROM access ORDER BY id', 'SELECT * FROM cakto_events ORDER BY order_id, event_type',
        'SELECT email, name, whatsapp, session_version FROM customers ORDER BY email', 'SELECT email FROM activation_fallbacks ORDER BY email'];
      const [access, events, customers, fallbacks] = await env.DB.batch(queries.map((sql) => env.DB.prepare(sql)));
      return Response.json({ access: access.results, events: events.results, customers: customers.results, fallbacks: fallbacks.results });
    }
    if (path === '/__fixture/force-failure' && request.method === 'POST') {
      await env.DB.prepare("CREATE TRIGGER fixture_fail_access BEFORE INSERT ON access WHEN NEW.email = 'failed@example.test' BEGIN SELECT RAISE(ABORT, 'fixture failed'); END").run();
      return Response.json({ ok: true });
    }
    return worker.fetch(request, { ...env, RESEND_API_KEY: undefined }, ctx);
  },
};`;

async function freePort() {
  const server = createServer();
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  await new Promise((ok, fail) => server.close((err) => err ? fail(err) : ok()));
  return port;
}

try {
  const migrationsDir = new URL('../migrations/', import.meta.url);
  const files = (await readdir(migrationsDir)).filter((file) => file.endsWith('.sql')).sort();
  const migrations = [];
  for (const file of files) {
    const sql = await readFile(new URL(file, migrationsDir), 'utf8');
    migrations.push(sql.replace(/^--.*$/gm, '').split(';').map((part) => part.trim()).filter(Boolean));
  }
  await Promise.all([
    copyFile(new URL('../src/worker.js', import.meta.url), join(fixture, 'worker.js')),
    writeFile(join(fixture, 'entry.js'), entry),
    writeFile(join(fixture, 'migrations.json'), JSON.stringify(migrations)),
    writeFile(join(fixture, 'wrangler.json'), JSON.stringify({
      name: 'mess-cakto-simulacao', main: 'entry.js', compatibility_date: '2026-12-01',
      d1_databases: [{ binding: 'DB', database_name: 'fixture', database_id: '00000000-0000-4000-8000-000000000001' }],
      vars: { ADMIN_USERNAME: 'admin', ADMIN_PASSWORD_HASH: hash, SESSION_SECRET: sessionSecret, CAKTO_WEBHOOK_SECRET: secret },
    })),
  ]);
  const port = await freePort();
  const inspector = await freePort();
  const args = ['dev', '--local', '--persist-to', 'state', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', String(inspector)];
  const options = { cwd: fixture, detached: process.platform !== 'win32', windowsHide: true,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] };
  // Opcionalmente passe o caminho do wrangler.js já instalado como primeiro argumento.
  dev = process.argv[2]
    ? spawn(process.execPath, [resolve(process.argv[2]), ...args], options)
    : spawn(`npx --offline wrangler ${args.join(' ')}`, { ...options, shell: true });
  dev.stdout.on('data', (data) => { logs = (logs + data).slice(-6000); });
  dev.stderr.on('data', (data) => { logs = (logs + data).slice(-6000); });
  const base = `http://127.0.0.1:${port}`;
  const request = (path, body, cookie) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(path === endpoint ? { Origin: 'https://app.cakto.com.br' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(6000),
  });
  const expectStatus = async (call, status) => {
    const response = await call;
    assert.equal(response.status, status);
    return response;
  };
  const jsonResponse = async (call) => (await expectStatus(call, 200)).json();
  const snapshot = () => jsonResponse(request('/__fixture/state'));
  let ready = false;
  for (let attempt = 0; attempt < 240 && dev.exitCode === null; attempt++) {
    try { await request('/__ready'); ready = true; break; }
    catch { await delay(250); }
  }
  assert.ok(ready, 'Wrangler local indisponível. O pacote wrangler precisa estar no cache do npx.');
  await jsonResponse(request('/__fixture/seed', {}));
  await jsonResponse(request('/__fixture/force-failure', {}));

  const approvedAt = Math.floor(Date.now() / 1000) - 2 * second;
  const data = (id, email, checkout, overrides = {}) => ({
    id, refId: id.toUpperCase(), status: 'paid', amount: 99, currency: 'BRL',
    customer: { email, name: 'Cliente de simulação', phone: '5511999999999' },
    product: { id: 'produto-exemplo', name: 'Produto de simulação' },
    checkoutUrl: `https://pay.cakto.com.br/${checkout}?callback=fixture`,
    createdAt: new Date((approvedAt - 100) * 1000).toISOString(),
    paidAt: new Date(approvedAt * 1000).toISOString(),
    ...overrides,
  });
  const deliver = (event, item) => jsonResponse(request(endpoint, { secret, event, data: item }));
  const current = (state, email, plan) => state.access.find((row) => row.email === email && row.cakto_plan === plan);
  const house = data('order-house', 'HOUSE@example.test', 'uowngkw_1510811');
  const flash = data('order-flash', 'flash@example.test', '3wmpvxb_1510831');
  const country = data('order-country', 'country@example.test', '32jwcmc_1510835');
  const monthly = data('order-month', 'month@example.test', 'kog5ckd_1510844');
  const annual = data('order-year', 'year@example.test', 'kog5ckd_1510844', {
    offer: { id: '3jwzuqg', name: 'VIP Rogério Mess Anual' },
  });

  await expectStatus(request(endpoint, { secret: 'invalid-fixture', event: 'purchase_approved', data: house }), 401);
  await expectStatus(request(endpoint, { secret, data: 'x'.repeat(65536) }), 413);
  assert.deepEqual(await Promise.all([deliver('purchase_approved', house), deliver('purchase_approved', house)]), [{ ok: true }, { ok: true }]);
  await deliver('purchase_approved', [flash, country, annual]);
  await Promise.all([deliver('purchase_approved', monthly), deliver('subscription_created', monthly)]);
  const unknown = data('order-unknown', 'unknown@example.test', 'unknown');
  await deliver('purchase_approved', unknown);
  const failed = data('order-fail', 'failed@example.test', 'uowngkw_1510811');
  await deliver('purchase_approved', failed);
  await deliver('purchase_refused', data('order-refused', 'refused@example.test', 'uowngkw_1510811'));
  await deliver('subscription_renewal_refused', { ...monthly, id: 'month-unpaid', status: 'refused' });

  let state = await snapshot();
  assert.equal(state.access.length, 5);
  for (const [email, plan] of [['house', 'house'], ['flash', 'flashback'], ['country', 'sertanejo']]) {
    const row = current(state, `${email}@example.test`, plan);
    assert.equal(row.created_at, approvedAt);
    assert.equal(row.expires_at, null);
  }
  const monthEnd = approvedAt + 32 * second;
  const yearEnd = approvedAt + 366 * second;
  assert.equal(current(state, 'month@example.test', 'vip').expires_at, monthEnd);
  assert.equal(current(state, 'year@example.test', 'vip-anual').expires_at, yearEnd);
  assert.equal(current(state, 'year@example.test', 'vip-anual').slug, 'vip');
  assert.equal(state.events.filter((row) => row.order_id === house.id).length, 1);
  assert.equal(state.events.filter((row) => row.order_id === monthly.id && row.result === 'granted').length, 1);
  assert.equal(state.events.find((row) => row.order_id === unknown.id).result, 'unknown_product');
  assert.equal(state.events.find((row) => row.order_id === failed.id).result, 'processing_failed');
  assert.ok(!state.customers.some((row) => row.email === failed.customer.email));
  assert.ok(state.events.every((row) => !row.summary.includes(secret) && !row.summary.includes('5511999999999')));

  const renewalAt = approvedAt + second;
  const renewal = { ...monthly, id: 'month-renewal', paidAt: new Date(renewalAt * 1000).toISOString() };
  await deliver('subscription_renewed', renewal);
  await deliver('subscription_renewed', renewal);
  assert.equal(current(await snapshot(), 'month@example.test', 'vip').expires_at, monthEnd + 32 * second);
  await deliver('subscription_renewed', { ...renewal, id: 'month-renewal-early' });
  state = await snapshot();
  assert.equal(current(state, 'month@example.test', 'vip').expires_at, renewalAt + 64 * second);
  await deliver('subscription_canceled', monthly);
  assert.equal(current(await snapshot(), 'month@example.test', 'vip').revoked, 0);

  const admin = await expectStatus(request('/api/login', { username: 'admin', password: adminPassword }), 200);
  const adminCookie = admin.headers.get('Set-Cookie').split(';')[0];
  const getCustomers = async () => (await jsonResponse(request('/api/admin/customers', undefined, adminCookie))).customers;
  let buyer;
  for (let attempt = 0; attempt < 40; attempt++) {
    buyer = (await getCustomers()).find((row) => row.email === 'house@example.test');
    if (buyer?.activation_link) break;
    await delay(75);
  }
  assert.equal(buyer.whatsapp, '5511999999999');
  const activationUrl = new URL(buyer.activation_link);
  assert.equal(activationUrl.pathname, '/meus-sets/');
  const token = new URLSearchParams(activationUrl.hash.slice(1)).get('ativar');
  assert.match(token, /^[a-f0-9]{64}$/);
  const session = await expectStatus(request('/api/cliente/ativar', { token, password: 'Local password only' }), 200);
  const cookie = session.headers.get('Set-Cookie').split(';')[0];
  assert.ok(!(await getCustomers()).find((row) => row.email === buyer.email).activation_link);
  await deliver('refund', house);
  await deliver('chargeback', house);
  await expectStatus(request('/api/cliente/me', undefined, cookie), 401);
  await deliver('chargeback', flash);
  await deliver('refund', annual);
  const early = data('early-refund', 'early@example.test', 'uowngkw_1510811');
  await deliver('refund', early);
  await deliver('purchase_approved', early);
  state = await snapshot();
  assert.equal(current(state, 'house@example.test', 'house').revoked, 1);
  assert.equal(current(state, 'flash@example.test', 'flashback').revoked, 1);
  assert.equal(current(state, 'year@example.test', 'vip-anual').revoked, 1);
  assert.equal(state.customers.find((row) => row.email === buyer.email).session_version, 2);
  assert.ok(!state.customers.some((row) => row.email === early.customer.email));
  assert.equal(state.events.find((row) => row.order_id === house.id && row.event_type === 'purchase_approved').mail_status, 'skipped');
  const recovery = await jsonResponse(request('/api/cliente/esqueci', { email: 'country@example.test' }));
  assert.deepEqual(recovery, await jsonResponse(request('/api/cliente/esqueci', { email: 'missing@example.test' })));
  assert.ok((await getCustomers()).find((row) => row.email === 'country@example.test').activation_link);
  const manual = await jsonResponse(request('/api/admin/customers', { email: 'manual@example.test', name: 'Manual', slugs: ['house'] }, adminCookie));
  assert.match(manual.link, /meus-sets\/#ativar=/);
  const replacement = await jsonResponse(request('/api/admin/customers/link', { email: 'manual@example.test' }, adminCookie));
  assert.notEqual(manual.link, replacement.link);
  assert.equal((await getCustomers()).find((row) => row.email === 'manual@example.test').activation_link, replacement.link);
  const manualOrder = data('order-manual-cakto', 'manual@example.test', 'unmapped-code', {
    product: { name: 'Pack House' },
  });
  await deliver('purchase_approved', manualOrder);
  const repurchase = { ...manualOrder, id: 'order-manual-repurchase', paidAt: new Date(renewalAt * 1000).toISOString() };
  await deliver('purchase_approved', repurchase);
  await deliver('purchase_approved', { ...manualOrder, id: 'order-manual-older' });
  assert.equal(current(await snapshot(), manualOrder.customer.email, 'house').created_at, renewalAt);
  await deliver('refund', manualOrder);
  const remaining = (await snapshot()).access.filter((row) => row.email === 'manual@example.test' && !row.revoked);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].source, 'manual');
  console.log('Cakto e fluxo de e-mail sem chave: verificações locais passaram.');
} catch (error) {
  console.error(error.message);
  console.error(logs.replaceAll(secret, '[omitido]').replaceAll(hash, '[omitido]').replaceAll(sessionSecret, '[omitido]'));
  process.exitCode = 1;
} finally {
  if (dev?.pid && dev.exitCode === null) {
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(dev.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else process.kill(-dev.pid, 'SIGTERM');
    } catch { /* o processo pode já ter encerrado */ }
  }
  if (dirname(resolve(fixture)) === root) await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
