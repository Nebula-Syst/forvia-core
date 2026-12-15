// What happens to a write when Postgres fails, two devices sync at once, or the process is told
// to stop: nothing acknowledged may be lost, and nothing lost may be acknowledged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createDatabase, startServer, register, client, internalHeaders, waitFor, sleep } from './helpers.mjs';

// Nebula's anti-cheat scan, slowed down: the window in which concurrent syncs used to collide.
let db, server, nebula, internal, scanDelay = 0, scans = 0;
before(async () => {
  db = await createDatabase();
  nebula = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      scans++;
      await sleep(scanDelay);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ state: JSON.parse(Buffer.concat(chunks).toString()).state }));
    });
  });
  await new Promise(r => nebula.listen(0, '127.0.0.1', r));
  server = await startServer({ databaseUrl: db.url, env: { NEBULA_URL: `http://127.0.0.1:${nebula.address().port}` } });
  internal = client(server.url);
});
after(async () => { await server?.stop(); nebula?.closeAllConnections(); nebula?.close(); await db?.drop(); });

const patchUser = (uid, patch) => internal.post('/internal/user', { uid, patch }, internalHeaders);
const getUser = async uid => (await internal.get('/internal/user?uid=' + uid, internalHeaders)).body.user;
// A trigger that raises: the statement reaches Postgres and Postgres refuses it.
async function breakTable(table) {
  await db.query(`CREATE OR REPLACE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
  await db.query(`CREATE TRIGGER broken BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION fail()`);
  return () => db.query(`DROP TRIGGER broken ON ${table}`);
}

test('a user patch that could not be saved is an error, and is undone', async () => {
  const { user } = await register(server.url);
  assert.equal((await patchUser(user.id, { coins: 5 })).status, 200);
  const repair = await breakTable('kv_users');
  try {
    assert.equal((await patchUser(user.id, { coins: 99, fresh: true })).status, 500);
    const u = await getUser(user.id);
    assert.equal(u.coins, 5);
    assert.ok(!('fresh' in u));
  } finally { await repair(); }
  // One failed save doesn't stop the next.
  assert.equal((await patchUser(user.id, { coins: 6 })).status, 200);
  const { rows } = await db.query(`SELECT data FROM kv_users WHERE data->>'id' = $1`, [user.id]);
  assert.equal(rows[0].data.coins, 6);
});

test('a sync that could not be saved is an error, and retrying it works', async () => {
  const { c, user } = await register(server.url);
  const state = { workouts: [{ id: 'w1', d: '2026-01-05' }] };
  const repair = await breakTable('user_state');
  try { assert.equal((await c.put('/api/data', { state })).status, 500); } finally { await repair(); }
  assert.equal((await c.put('/api/data', { state })).status, 200);
  const { rows } = await db.query('SELECT data FROM user_state WHERE user_id = $1', [user.id]);
  assert.deepEqual(rows[0].data.workouts.map(w => w.id), ['w1']);
});

test('two devices syncing at once both keep what they added', async () => {
  const { c, user } = await register(server.url);
  scanDelay = 150;
  try {
    const push = n => c.put('/api/data', { state: { workouts: [{ id: 'w' + n, d: '2026-01-05' }], foodDiary: { '2026-01-05': [{ id: 'f' + n }] } } });
    const all = await Promise.all([push(1), push(2), push(3)]);
    assert.deepEqual(all.map(r => r.status), [200, 200, 200]);
  } finally { scanDelay = 0; }
  const { state } = (await c.get('/api/data')).body;
  assert.deepEqual(state.workouts.map(w => w.id).sort(), ['w1', 'w2', 'w3']);
  assert.deepEqual(state.foodDiary['2026-01-05'].map(f => f.id).sort(), ['f1', 'f2', 'f3']);
  const { rows } = await db.query('SELECT data FROM user_state WHERE user_id = $1', [user.id]);
  assert.equal(rows[0].data.workouts.length, 3);
});

test('one user syncing does not hold up another', async () => {
  const a = await register(server.url), b = await register(server.url);
  scanDelay = 400;
  const t0 = Date.now();
  try {
    await Promise.all([a, b].map(({ c }) => c.put('/api/data', { state: { workouts: [] } })));
  } finally { scanDelay = 0; }
  assert.ok(Date.now() - t0 < 750, 'the two syncs ran one after the other');
});

test('a state pushed by Nebula from an old mirror does not erase a newer workout', async () => {
  const { c, user } = await register(server.url);
  await c.put('/api/data', { state: { workouts: [{ id: 'old', d: '2026-01-05' }, { id: 'new', d: '2026-01-06' }] } });
  const r = await internal.put('/internal/state', { uid: user.id, state: { workouts: [{ id: 'old', d: '2026-01-05' }], streakSaves: ['2026-01-07'] } }, internalHeaders);
  assert.equal(r.status, 200);
  const { state } = (await c.get('/api/data')).body;
  assert.deepEqual(state.workouts.map(w => w.id).sort(), ['new', 'old']);
  assert.deepEqual(state.streakSaves, ['2026-01-07']);
});

test('a paid streak save survives a sync from a device that does not know about it', async () => {
  const { c, user } = await register(server.url);
  await internal.put('/internal/state', { uid: user.id, state: { streakSaves: ['2026-01-07'] } }, internalHeaders);
  const r = await c.put('/api/data', { state: { workouts: [], streakSaves: [] } });
  assert.deepEqual(r.body.streakSaves, ['2026-01-07']);
  assert.deepEqual((await c.get('/api/data')).body.state.streakSaves, ['2026-01-07']);
});

test('deleting an account during a sync does not bring its data back', async () => {
  const { c, user, password } = await register(server.url);
  scanDelay = 300;
  const seen = scans;
  try {
    const sync = c.put('/api/data', { state: { workouts: [{ id: 'w1', d: '2026-01-05' }] } });
    await waitFor(() => scans > seen, { what: 'sync in progress' });
    const other = client(server.url); other.cookie = c.cookie;
    assert.equal((await other.post('/api/account/delete', { password })).status, 200);
    await sync;
  } finally { scanDelay = 0; }
  await waitFor(async () => (await db.query('SELECT 1 FROM user_state WHERE user_id = $1', [user.id])).rowCount === 0, { what: 'state removed' });
});

test('SIGTERM finishes the request in flight and the writes behind it', async () => {
  const own = await createDatabase();
  const s = await startServer({ databaseUrl: own.url, env: { NEBULA_URL: `http://127.0.0.1:${nebula.address().port}` } });
  try {
    const { c, user } = await register(s.url);
    // Saves are slow, so the rename below is answered long before it reaches the table.
    await own.query(`CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.5); RETURN NEW; END $$`);
    await own.query('CREATE TRIGGER slow BEFORE INSERT OR UPDATE ON kv_users FOR EACH ROW EXECUTE FUNCTION slow()');
    assert.equal((await c.post('/api/account/name', { firstName: 'Last', lastName: 'Change' })).status, 200);
    scanDelay = 300;
    const seen = scans;
    const sync = c.put('/api/data', { state: { workouts: [{ id: 'w1', d: '2026-01-05' }] } });
    await waitFor(() => scans > seen, { what: 'sync in progress' });
    await s.stop();
    assert.equal((await sync).status, 200);
    assert.equal((await own.query(`SELECT data FROM kv_users WHERE data->>'id' = $1`, [user.id])).rows[0].data.firstName, 'Last');
    assert.equal((await own.query('SELECT 1 FROM user_state WHERE user_id = $1', [user.id])).rowCount, 1);
  } finally { scanDelay = 0; await s.stop(); await own.drop(); }
});

test('SIGTERM still exits within the limit when Postgres never answers', async () => {
  const own = await createDatabase();
  const s = await startServer({ databaseUrl: own.url });
  try {
    const { c } = await register(s.url);
    await own.query(`CREATE FUNCTION stuck() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(60); RETURN NEW; END $$`);
    await own.query('CREATE TRIGGER stuck BEFORE INSERT OR UPDATE ON kv_users FOR EACH ROW EXECUTE FUNCTION stuck()');
    await c.post('/api/account/name', { firstName: 'A', lastName: 'B' });
    const t0 = Date.now();
    await s.stop();
    assert.ok(Date.now() - t0 < 9500, 'took longer than docker stop waits');
  } finally { await s.stop(); await own.drop(); }
});
