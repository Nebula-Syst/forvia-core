// Guessing passwords gets slow, the owner keeps a way in, and hashing doesn't stall the server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase, startServer, register, client, newEmail, sleep, PASSWORD } from './helpers.mjs';

const WINDOW = 4000;
let db, server;
before(async () => { db = await createDatabase(); server = await startServer({ databaseUrl: db.url, env: { LIMIT_WINDOW_MS: String(WINDOW) } }); });
after(async () => { await server?.stop(); await db?.drop(); });

const from = ip => ({ 'X-Real-IP': ip });
const login = (email, password, ip) => client(server.url).post('/api/login', { email, password }, from(ip));
const codes = rs => rs.map(r => r.status);

test('ten wrong passwords, even at once, then 429 until the window ends', async () => {
  const { email } = await register(server.url);
  const all = codes(await Promise.all(Array.from({ length: 15 }, () => login(email, 'wrong', '203.0.113.1'))));
  assert.equal(all.filter(s => s === 401).length, 10);
  assert.equal(all.filter(s => s === 429).length, 5);
  const blocked = await login(email, PASSWORD, '203.0.113.1');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  // Someone else, and the same person from elsewhere, are unaffected.
  assert.equal((await login(email, PASSWORD, '203.0.113.2')).status, 200);
  await sleep(WINDOW + 200);
  assert.equal((await login(email, PASSWORD, '203.0.113.1')).status, 200);
});

test('an attack from many addresses is limited, but not for the owner', async () => {
  const { email } = await register(server.url);
  assert.equal((await login(email, PASSWORD, '198.51.100.1')).status, 200);
  const all = codes(await Promise.all(Array.from({ length: 120 }, (_, i) => login(email, 'wrong', '192.0.2.' + (i + 1)))));
  assert.equal(all.filter(s => s === 429).length, 20);
  assert.equal((await login(email, PASSWORD, '192.0.2.200')).status, 429);
  assert.equal((await login(email, PASSWORD, '198.51.100.1')).status, 200);
});

test('addresses in one IPv6 /64 count as one', async () => {
  const { email } = await register(server.url);
  for (let i = 1; i <= 10; i++) await login(email, 'wrong', `2001:db8:0:1::${i}`);
  assert.equal((await login(email, PASSWORD, '2001:db8:0:1:aaaa::1')).status, 429);
  assert.equal((await login(email, PASSWORD, '2001:db8:0:2::1')).status, 200);
});

test('password reset mails are limited the same for a stranger as for an account', async () => {
  const { email } = await register(server.url);
  for (const e of [email, newEmail('nobody')]) {
    const c = client(server.url), all = [];
    for (let i = 0; i < 6; i++) all.push((await c.post('/api/account/forgot-password', { email: e })).status);
    assert.deepEqual(all, [200, 200, 200, 200, 200, 429]);
  }
});

test('the current password cannot be guessed from a stolen session either', async () => {
  const { c } = await register(server.url);
  const all = [];
  for (let i = 0; i < 11; i++) all.push((await c.post('/api/account/password', { currentPassword: 'wrong', password: 'another one' })).status);
  assert.deepEqual([all[9], all[10]], [401, 429]);
});

test('two sign-ups with one email at once make one account', async () => {
  const email = newEmail('twin');
  const all = await Promise.all([1, 2, 3].map(() => client(server.url).post('/api/register', { name: 'T', email, password: PASSWORD })));
  assert.deepEqual(codes(all).sort(), [200, 409, 409]);
});

test('other requests are answered while passwords are being checked', async () => {
  const { email } = await register(server.url);
  let checking = true;
  const logins = Promise.all(Array.from({ length: 40 }, (_, i) => login(email, 'wrong', '203.0.113.' + (i + 50)))).then(() => { checking = false; });
  await sleep(20);
  let answered = 0;
  while (checking) { await fetch(server.url + '/api/health'); answered++; }
  await logins;
  assert.ok(answered > 10, `only ${answered} answered`);
});
