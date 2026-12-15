// Two devices, one account: neither may erase what the other did, and a delete stays deleted.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mergeState } from '../sync-merge.js';
import { createDatabase, startServer, register } from './helpers.mjs';

let db, server;
before(async () => { db = await createDatabase(); server = await startServer({ databaseUrl: db.url }); });
after(async () => { await server?.stop(); await db?.drop(); });

const NOW = Date.now();
const at = (ms, del) => ({ at: NOW - ms, ...(del ? { del: true } : {}) });

test('an out-of-date device erases nothing made on another', async () => {
  const { c } = await register(server.url);
  const full = {
    unit: 'lb', routines: [{ id: 'r1', name: 'Push' }], bodyweight: [{ d: '2026-01-02', w: 80 }],
    measurements: [{ d: '2026-01-02', values: { waist: 80 } }], customEx: [{ id: 'x1' }], customFoods: [{ id: 'f1' }],
    savedMeals: [{ id: 'm1' }], waterLog: { '2026-01-02': 500 }, exWeights: { 1001: 60 },
    sync: { unit: at(1000) },
  };
  assert.equal((await c.put('/api/data', { state: full })).status, 200);
  const stale = { unit: 'kg', routines: [{ id: 'r2' }], bodyweight: [{ d: '2026-01-01', w: 81 }], measurements: [], customEx: [], customFoods: [], savedMeals: [], waterLog: {}, exWeights: {}, sync: {} };
  const r = await c.put('/api/data', { state: stale });
  const { state } = (await c.get('/api/data')).body;
  for (const s of [state, r.body.merged]) {
    assert.equal(s.unit, 'lb');
    assert.deepEqual(s.routines.map(x => x.id), ['r2', 'r1']);
    assert.deepEqual(s.bodyweight.map(x => x.d), ['2026-01-01', '2026-01-02']);
    for (const f of ['measurements', 'customEx', 'customFoods', 'savedMeals', 'waterLog', 'exWeights']) assert.deepEqual(s[f], full[f], f);
  }
});

test('a deleted item does not come back from a device that still has it', async () => {
  const { c } = await register(server.url);
  const r1 = { id: 'r1', name: 'Push' };
  await c.put('/api/data', { state: { routines: [r1], sync: { 'routines:r1': at(5000) } } });
  await c.put('/api/data', { state: { routines: [], sync: { 'routines:r1': at(1000, true) } } });
  const r = await c.put('/api/data', { state: { routines: [r1], sync: { 'routines:r1': at(5000) } } });
  assert.deepEqual(r.body.merged.routines, []);
  assert.deepEqual((await c.get('/api/data')).body.state.routines, []);
});

test('an app that predates the stamps can still delete, and does not lose the stamps', async () => {
  const { c } = await register(server.url);
  await c.put('/api/data', { state: { routines: [{ id: 'r1' }, { id: 'r2' }], sync: { 'routines:r1': at(5000) } } });
  await c.put('/api/data', { state: { routines: [{ id: 'r1' }] } });
  const { state } = (await c.get('/api/data')).body;
  assert.deepEqual(state.routines, [{ id: 'r1' }]);
  assert.ok(state.sync['routines:r1']);
});

test('the newest edit of one item wins, whichever arrives last', () => {
  const older = { routines: [{ id: 'r', name: 'old' }], sync: { 'routines:r': at(2000) } };
  const newer = { routines: [{ id: 'r', name: 'new' }], sync: { 'routines:r': at(1000) } };
  for (const m of [mergeState(older, newer), mergeState(newer, older)]) assert.equal(m.routines[0].name, 'new');
  // Edited after another device deleted it: the edit stands.
  const deleted = { routines: [], sync: { 'routines:r': at(1500, true) } };
  assert.equal(mergeState(deleted, newer).routines.length, 1);
  assert.equal(mergeState(deleted, older).routines.length, 0);
});

test('a clock running ahead cannot win forever', () => {
  const m = mergeState({ unit: 'kg', sync: { unit: { at: NOW + 1e9 } } }, { unit: 'lb', sync: { unit: { at: NOW } } }, NOW);
  assert.equal(m.unit, 'lb');
});

test('old delete marks are dropped, and odd data neither crashes nor loses rows', () => {
  assert.deepEqual(mergeState({}, { sync: { 'routines:r': { at: 1, del: true } } }).sync, {});
  const twice = { bodyweight: [{ d: '2026-01-01', w: 80 }, { d: '2026-01-01', w: 81 }], sync: {} };
  assert.equal(mergeState(twice, twice).bodyweight.length, 2);
  const m = mergeState(undefined, { routines: 'x', waterLog: [], sync: [], bodyweight: [null], workouts: [1], future: { a: 1 } });
  assert.deepEqual([m.routines, m.waterLog, m.workouts, m.future], [[], {}, [1], { a: 1 }]);
});
