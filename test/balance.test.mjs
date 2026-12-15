// Coins and credits: every change lands exactly once, whatever else is going on.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase, startServer, register, client, internalHeaders } from './helpers.mjs';

let db, server;
before(async () => { db = await createDatabase(); server = await startServer({ databaseUrl: db.url }); });
after(async () => { await server?.stop(); await db?.drop(); });

const change = (uid, delta, key, more = {}) => client(server.url).post('/internal/balance', { uid, field: 'coins', delta, key, ...more }, internalHeaders);
const stored = async uid => (await db.query(`SELECT data FROM kv_users WHERE data->>'id' = $1`, [uid])).rows[0].data;

test('simultaneous changes all count, and are stored when answered', async () => {
  const { user } = await register(server.url);
  const all = await Promise.all(Array.from({ length: 20 }, (_, i) => change(user.id, 5, 'k' + i)));
  assert.ok(all.every(r => r.status === 200 && r.body.applied));
  assert.equal((await stored(user.id)).coins, 100);
});

test('repeating a key changes nothing, even at the same time', async () => {
  const { user } = await register(server.url);
  const all = await Promise.all([1, 2, 3].map(() => change(user.id, 10, 'same')));
  assert.equal(all.filter(r => r.body.applied).length, 1);
  assert.ok(all.every(r => r.body.balance === 10));
});

test('a balance never goes below zero, and a refused purchase buys nothing', async () => {
  const { user } = await register(server.url);
  await change(user.id, 10, 'a');
  const all = await Promise.all([1, 2].map(i => change(user.id, -8, 'spend' + i, { patch: { proUntil: i } })));
  assert.deepEqual(all.map(r => r.status).sort(), [200, 409]);
  const u = await stored(user.id);
  assert.deepEqual([u.coins, u.proUntil], [2, 1]);
});

test('a change that could not be saved is undone and can be repeated with its key', async () => {
  const { user } = await register(server.url);
  await db.query(`CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
  await db.query('CREATE TRIGGER broken BEFORE INSERT OR UPDATE ON kv_users FOR EACH ROW EXECUTE FUNCTION fail()');
  try { assert.equal((await change(user.id, 10, 'k')).status, 500); } finally { await db.query('DROP TRIGGER broken ON kv_users'); }
  assert.deepEqual((await change(user.id, 10, 'k')).body, { applied: true, balance: 10 });
});

test('only known balances, whole amounts and internal callers', async () => {
  const { user } = await register(server.url);
  for (const bad of [{ field: 'pwd' }, { delta: 0 }, { delta: 1.5 }, { delta: '5' }, { key: '' }]) assert.equal((await change(user.id, 1, 'k', bad)).status, 400);
  assert.equal((await change('gone', 1, 'k')).status, 404);
  assert.equal((await client(server.url).post('/internal/balance', { uid: user.id, field: 'coins', delta: 1, key: 'x' })).status, 403);
  await change(user.id, 1, 'secret');
  const r = await client(server.url).get('/internal/user?uid=' + user.id, internalHeaders);
  assert.ok(!('balanceKeys' in r.body.user));
});
