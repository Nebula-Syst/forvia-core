// Merges two copies of one user's state, item by item. Forvia's frontend carries the same file
// (frontend/src/lib/sync-merge.js) to fold the server's answer back in: change both together.
//
// `state.sync` holds when each item last changed, stamped by the app on every edit:
//   { 'routines:<id>': { at: <ms> }, 'bodyweight:<date>': { at: <ms>, del: true }, 'unit': { at } }
// The newer stamp wins. `del` is what tells "deleted on purpose" from "this device never saw it":
// an item missing from one side without it is kept.
//
// The rule for each part of the state:
//   LISTS                          by item, keyed by the field given here
//   MAPS                           by key
//   OWN_RULES                      not touched here; see mergeWorkoutsInto and friends in server.js
//   everything else (settings)     each top-level field as a whole, so an unknown new one is covered
export const LISTS = {
  routines: 'id', customEx: 'id', customFoods: 'id', savedMeals: 'id', bodyweight: 'd', measurements: 'd',
};
export const MAPS = ['exWeights', 'waterLog'];
export const OWN_RULES = ['_ts', 'sync', 'active', 'workouts', 'deletedWorkoutIds', 'foodDiary', 'deletedFoodEntryIds', 'streakSaves'];
const DELETED_MAX_AGE_MS = 180 * 86400000;

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);

// The state as a flat Map of sync key -> value. A list's value is an array: nothing stops an old
// state from holding two rows for one date, and neither may be dropped for it.
export function syncItems(state) {
  const items = new Map();
  for (const [field, value] of Object.entries(state || {})) {
    if (OWN_RULES.includes(field) || value === undefined) continue;
    if (LISTS[field]) {
      for (const row of Array.isArray(value) ? value : []) {
        const key = `${field}:${row?.[LISTS[field]] ?? ''}`;
        if (items.has(key)) items.get(key).push(row); else items.set(key, [row]);
      }
    } else if (MAPS.includes(field)) {
      for (const [k, v] of Object.entries(isObject(value) ? value : {})) items.set(`${field}:${k}`, v);
    } else items.set(field, value);
  }
  return items;
}

// `incoming` with everything `stored` knows better folded in. On a tie `incoming` wins, and its
// order is kept. `now` caps stamps from a device whose clock runs ahead: it would win forever.
export function mergeState(stored, incoming, now = Date.now()) {
  const a = syncItems(stored), b = syncItems(incoming);
  const stampsOf = state => new Map(Object.entries(isObject(state?.sync) ? state.sync : {})
    .filter(([, s]) => Number.isFinite(s?.at))
    .map(([k, s]) => [k, { at: Math.min(s.at, now), ...(s.del ? { del: true } : {}) }]));
  const sa = stampsOf(stored), sb = stampsOf(incoming);

  const stamps = new Map(), items = new Map();
  for (const key of new Set([...b.keys(), ...a.keys(), ...sb.keys(), ...sa.keys()])) {
    const storedIsNewer = (sa.get(key)?.at || 0) > (sb.get(key)?.at || 0);
    const stamp = storedIsNewer ? sa.get(key) : sb.get(key);
    const [first, second] = storedIsNewer ? [a, b] : [b, a];
    if (stamp?.del) {
      if (stamp.at >= now - DELETED_MAX_AGE_MS) stamps.set(key, stamp);
      continue;
    }
    if (stamp) stamps.set(key, stamp);
    if (first.has(key)) items.set(key, first.get(key));
    else if (second.has(key)) items.set(key, second.get(key));
  }

  const out = Object.fromEntries(OWN_RULES.filter(f => f in incoming).map(f => [f, incoming[f]]));
  for (const field of Object.keys(LISTS)) if (stored?.[field] || incoming[field]) out[field] = [];
  const maps = Object.fromEntries(MAPS.filter(f => stored?.[f] || incoming[f]).map(f => [f, []]));
  const settings = [];
  for (const [key, value] of items) {
    const at = key.indexOf(':'), field = key.slice(0, at);
    if (at > 0 && LISTS[field]) out[field].push(...value);
    else if (at > 0 && maps[field]) maps[field].push([key.slice(at + 1), value]);
    else settings.push([key, value]);
  }
  for (const field of Object.keys(LISTS)) {
    if (LISTS[field] === 'd' && out[field]) out[field].sort((x, y) => (x?.d < y?.d ? -1 : x?.d > y?.d ? 1 : 0));
  }
  for (const [field, entries] of Object.entries(maps)) out[field] = Object.fromEntries(entries);
  return { ...Object.fromEntries(settings), ...out, sync: Object.fromEntries(stamps) };
}
