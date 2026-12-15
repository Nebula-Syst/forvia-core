// saveAll against a real Postgres: it must leave exactly what is in memory, writing only what changed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from './helpers.mjs';

const TABLE = 'kv_users', NAME = 'users';
let own, m;
const writes = async () => (await own.query('SELECT op, count(*)::int n FROM w GROUP BY op')).rows.reduce((o, r) => ({ ...o, [r.op]: r.n }), {});
const inDb = async () => (await own.query(`SELECT data FROM ${TABLE} ORDER BY row_id`)).rows.map(r => r.data);
const fresh = async () => { await own.query('TRUNCATE w'); };
before(async () => {
  own = await createDatabase();
  process.env.DATABASE_URL = own.url;
  m = await import('../db.js');
  await m.ensureSchema();
  await own.query('CREATE TABLE w (op TEXT)');
  await own.query(`CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO w VALUES (TG_OP); RETURN NULL; END $$`);
  await own.query(`CREATE TRIGGER note AFTER INSERT OR UPDATE OR DELETE ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION note()`);
});
after(async () => { await m?.pool.end(); await own?.drop(); });

let db;
beforeEach(async () => {
  await own.query(`TRUNCATE ${TABLE}`);
  await own.query(`INSERT INTO ${TABLE} (data) SELECT jsonb_build_object('id', 'i' || n, 'v', 0) FROM generate_series(1, 50) n`);
  db = await m.loadAll();
  await fresh();
});

test('each kind of change writes only its own row', async () => {
  const list = db[NAME];
  await m.saveAll(db);
  assert.deepEqual(await writes(), {});
  list[3].v = 1;                               // edited in place
  db[NAME] = list.map((x, i) => (i === 7 ? { ...x, v: 2 } : x));   // replaced by a copy
  db[NAME].push({ id: 'new' });
  db[NAME] = db[NAME].filter(x => x.id !== 'i20');
  await m.saveAll(db);
  assert.deepEqual(await writes(), { UPDATE: 2, INSERT: 1, DELETE: 1 });
  assert.deepEqual(await inDb(), db[NAME]);
  await fresh();
  db[NAME].at(-1).v = 9;                       // a row this process inserted itself
  await m.saveAll(db);
  assert.deepEqual(await writes(), { UPDATE: 1 });
});

test('the order of the list is kept', async () => {
  db[NAME].unshift({ id: 'first' });
  await m.saveAll(db);
  db[NAME].reverse();
  await m.saveAll(db);
  assert.deepEqual(await inDb(), db[NAME]);
  assert.deepEqual((await m.loadAll())[NAME], db[NAME]);
});

test('rows without an id, repeated ids and empty lists', async () => {
  db[NAME] = [{ a: 1 }, { a: 1 }, { id: 'x', n: 1 }, { id: 'x', n: 2 }];
  await m.saveAll(db);
  db[NAME] = db[NAME].map(x => ({ ...x, more: true }));
  await m.saveAll(db);
  assert.deepEqual(await inDb(), db[NAME]);
  db[NAME] = [];
  await m.saveAll(db);
  assert.deepEqual(await inDb(), []);
});

test('after a failed save the next one stores everything, once', async () => {
  await own.query(`CREATE FUNCTION fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`);
  await own.query(`CREATE TRIGGER broken BEFORE UPDATE ON ${TABLE} FOR EACH ROW EXECUTE FUNCTION fail()`);
  db[NAME].push({ id: 'new' });
  db[NAME][0].v = 1;
  try { await assert.rejects(m.saveAll(db), /disk full/); } finally { await own.query(`DROP TRIGGER broken ON ${TABLE}`); }
  await m.saveAll(db);
  assert.deepEqual(await inDb(), db[NAME]);
});

test('more rows than one statement has parameters for', async () => {
  for (let i = 0; i < 70000; i++) db[NAME].push({ id: 'big' + i });
  await m.saveAll(db);
  const rows = await inDb();
  assert.equal(rows.length, 70050);
  assert.ok(rows.every((r, i) => r.id === db[NAME][i].id));
});
