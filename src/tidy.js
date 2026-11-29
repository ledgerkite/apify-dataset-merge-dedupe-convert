// The table operations: filter, join, de-duplicate, only-new, pick/rename, sort, limit.
// Pure functions over arrays of plain objects. No network, no storage, so they are easy to test.
import { createHash } from 'node:crypto';

/** Read a field by name. "a.b" reads a nested value unless a field literally named "a.b" exists. */
export function getField(row, path) {
  if (row == null || typeof row !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(row, path)) return row[path];
  if (!path.includes('.')) return undefined;
  let cur = row;
  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

const isEmpty = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

/** JSON with object keys sorted, so two rows with the same content in a different key order compare equal. */
export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

function normalise(v, { ignoreCase, trim }) {
  if (typeof v === 'string') {
    let s = v;
    if (trim) s = s.trim().replace(/\s+/g, ' ');
    if (ignoreCase) s = s.toLowerCase();
    return s;
  }
  return v;
}

/** The comparison key of a row: the listed fields, or the whole row when no fields are given. */
export function rowKey(row, fields, opts = {}) {
  const o = { ignoreCase: !!opts.ignoreCase, trim: opts.trim !== false };
  if (!fields || fields.length === 0) {
    const whole = {};
    for (const k of Object.keys(row)) whole[k] = normalise(row[k], o);
    return stableStringify(whole);
  }
  return stableStringify(fields.map((f) => normalise(getField(row, f), o)));
}

export const hashKey = (key) => createHash('sha256').update(key).digest('hex').slice(0, 20);

const asNumber = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
  return null;
};
function compare(a, b) {
  const na = asNumber(a), nb = asNumber(b);
  if (na !== null && nb !== null) return na - nb;
  const sa = a == null ? '' : String(a), sb = b == null ? '' : String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
const text = (v) => (v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

export const OPERATORS = ['=', '!=', '>', '>=', '<', '<=', 'contains', 'not contains', 'starts with', 'ends with', 'in', 'not in', 'matches', 'is empty', 'is not empty'];

/** Build one test function from a filter like {field:"price", op:">", value:10}. Throws a readable error. */
export function compileFilter(f, index = 0) {
  const where = `Filter ${index + 1}`;
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error(`${where} must be an object like {"field": "price", "op": ">", "value": 10}.`);
  const { field, value } = f;
  const op = String(f.op ?? f.operator ?? '=').trim().toLowerCase();
  if (typeof field !== 'string' || !field) throw new Error(`${where} has no "field". Example: {"field": "price", "op": ">", "value": 10}.`);
  if (!OPERATORS.includes(op)) throw new Error(`${where} uses the operator "${f.op}", which is not supported. Use one of: ${OPERATORS.join(', ')}.`);
  const ci = f.ignoreCase !== false;
  const low = (v) => (ci ? text(v).toLowerCase() : text(v));
  switch (op) {
    case 'is empty': return (r) => isEmpty(getField(r, field));
    case 'is not empty': return (r) => !isEmpty(getField(r, field));
    case '=': return (r) => { const v = getField(r, field); const n = asNumber(v), m = asNumber(value); return n !== null && m !== null ? n === m : low(v) === low(value); };
    case '!=': { const eq = compileFilter({ ...f, op: '=' }, index); return (r) => !eq(r); }
    case '>': return (r) => !isEmpty(getField(r, field)) && compare(getField(r, field), value) > 0;
    case '>=': return (r) => !isEmpty(getField(r, field)) && compare(getField(r, field), value) >= 0;
    case '<': return (r) => !isEmpty(getField(r, field)) && compare(getField(r, field), value) < 0;
    case '<=': return (r) => !isEmpty(getField(r, field)) && compare(getField(r, field), value) <= 0;
    case 'contains': return (r) => low(getField(r, field)).includes(low(value));
    case 'not contains': return (r) => !low(getField(r, field)).includes(low(value));
    case 'starts with': return (r) => low(getField(r, field)).startsWith(low(value));
    case 'ends with': return (r) => low(getField(r, field)).endsWith(low(value));
    case 'in':
    case 'not in': {
      if (!Array.isArray(value)) throw new Error(`${where}: the "${op}" operator needs "value" to be a list, for example ["red", "blue"].`);
      const set = new Set(value.map(low));
      return op === 'in' ? (r) => set.has(low(getField(r, field))) : (r) => !set.has(low(getField(r, field)));
    }
    case 'matches': {
      let re;
      try { re = new RegExp(String(value), ci ? 'i' : ''); } catch (e) { throw new Error(`${where}: "${value}" is not a valid regular expression (${e.message}).`); }
      return (r) => re.test(text(getField(r, field)));
    }
    default: throw new Error(`${where}: unsupported operator.`);
  }
}

/** Keep rows that pass every filter (filterMode "all") or at least one (filterMode "any"). */
export function applyFilters(rows, filters, mode = 'all') {
  if (!filters || filters.length === 0) return rows;
  const tests = filters.map(compileFilter);
  return rows.filter((r) => (mode === 'any' ? tests.some((t) => t(r)) : tests.every((t) => t(r))));
}

/** Remove rows whose key was already seen. keep: "first" or "last" occurrence. Order of the kept rows is preserved. */
export function dedupe(rows, { fields = [], keep = 'first', ignoreCase = false, trim = true } = {}) {
  const opts = { ignoreCase, trim };
  if (keep === 'last') {
    const lastIndex = new Map();
    rows.forEach((r, i) => lastIndex.set(rowKey(r, fields, opts), i));
    const wanted = new Set(lastIndex.values());
    return rows.filter((_, i) => wanted.has(i));
  }
  const seen = new Set();
  return rows.filter((r) => { const k = rowKey(r, fields, opts); if (seen.has(k)) return false; seen.add(k); return true; });
}

/**
 * Add columns from a lookup table to each row whose key matches (like VLOOKUP, or a SQL join).
 * type "left" keeps rows with no match; "inner" drops them. Lookup columns never overwrite
 * existing ones unless a prefix makes them distinct.
 */
export function joinRows(rows, lookup, { leftKey, rightKey, type = 'left', prefix = '', ignoreCase = true } = {}) {
  const opts = { ignoreCase, trim: true };
  const index = new Map();
  for (const l of lookup) { const k = rowKey(l, [rightKey], opts); if (!index.has(k)) index.set(k, l); }
  const out = [];
  let matched = 0;
  for (const r of rows) {
    const hit = index.get(rowKey(r, [leftKey], opts));
    if (!hit) { if (type !== 'inner') out.push(r); continue; }
    matched++;
    const merged = { ...r };
    for (const [k, v] of Object.entries(hit)) {
      if (k === rightKey && !prefix) continue;
      const name = prefix + k;
      if (!(name in merged)) merged[name] = v;
    }
    out.push(merged);
  }
  return { rows: out, matched };
}

/** Keep, drop and rename columns. Keep is applied first (and sets column order), then drop, then rename. */
export function shapeFields(rows, { keep = [], drop = [], rename = {} } = {}) {
  const hasRename = rename && Object.keys(rename).length > 0;
  if (keep.length === 0 && drop.length === 0 && !hasRename) return rows;
  const dropSet = new Set(drop);
  return rows.map((r) => {
    let o = {};
    if (keep.length) for (const f of keep) { const v = getField(r, f); if (v !== undefined) o[f] = v; }
    else o = { ...r };
    for (const d of dropSet) delete o[d];
    if (hasRename) {
      const renamed = {};
      for (const [k, v] of Object.entries(o)) renamed[Object.prototype.hasOwnProperty.call(rename, k) ? rename[k] : k] = v;
      o = renamed;
    }
    return o;
  });
}

export function sortRows(rows, field, direction = 'asc') {
  if (!field) return rows;
  const sign = direction === 'desc' ? -1 : 1;
  // Empty values go last in both directions; ties keep their original order.
  return rows.map((r, i) => [r, i]).sort(([a, i], [b, j]) => {
    const va = getField(a, field), vb = getField(b, field);
    const ea = isEmpty(va), eb = isEmpty(vb);
    if (ea || eb) return ea === eb ? i - j : ea ? 1 : -1;
    return sign * compare(va, vb) || i - j;
  }).map(([r]) => r);
}

/** Check the options before any work is done, and say plainly what is wrong. Returns a list of problems. */
export function validateOptions(o) {
  const problems = [];
  const list = (v, name) => { if (v !== undefined && v !== null && !Array.isArray(v)) problems.push(`"${name}" must be a list.`); };
  list(o.filters, 'filters'); list(o.dedupeFields, 'dedupeFields'); list(o.keepFields, 'keepFields'); list(o.dropFields, 'dropFields');
  if (Array.isArray(o.filters)) o.filters.forEach((f, i) => { try { compileFilter(f, i); } catch (e) { problems.push(e.message); } });
  if (o.renameFields != null && (typeof o.renameFields !== 'object' || Array.isArray(o.renameFields))) problems.push('"renameFields" must be an object like {"old name": "new name"}.');
  if (o.keepDuplicate && !['first', 'last'].includes(o.keepDuplicate)) problems.push('"keepDuplicate" must be "first" or "last".');
  if (o.sortDirection && !['asc', 'desc'].includes(o.sortDirection)) problems.push('"sortDirection" must be "asc" or "desc".');
  if (o.filterMode && !['all', 'any'].includes(o.filterMode)) problems.push('"filterMode" must be "all" or "any".');
  if (o.hasLookup && (!o.joinKey || typeof o.joinKey !== 'string')) problems.push('A lookup table was given but "joinKey" is empty. Set "joinKey" to the column that both tables share.');
  if (!o.hasLookup && o.joinKey) problems.push('"joinKey" is set but no lookup table was given. Add a lookup dataset, lookup file or lookup rows, or clear "joinKey".');
  if (o.joinType && !['left', 'inner'].includes(o.joinType)) problems.push('"joinType" must be "left" or "inner".');
  if (o.maxRows != null && (!Number.isInteger(o.maxRows) || o.maxRows < 0)) problems.push('"maxRows" must be a whole number, 0 or more (0 means no limit).');
  return problems;
}

/**
 * Run the whole pipeline. `seenHashes` is the set of row keys output by earlier runs
 * (only used when onlyNew is on); the hashes of this run's output rows are returned so
 * the caller can remember them.
 */
export function runPipeline(rows, o = {}, { lookupRows = null, seenHashes = null } = {}) {
  const stats = { rowsIn: rows.length };
  let cur = applyFilters(rows, o.filters, o.filterMode || 'all');
  stats.removedByFilters = rows.length - cur.length;

  if (lookupRows) {
    const before = cur.length;
    const j = joinRows(cur, lookupRows, { leftKey: o.joinKey, rightKey: o.joinKeyLookup || o.joinKey, type: o.joinType || 'left', prefix: o.joinPrefix || '', ignoreCase: o.ignoreCase !== false });
    cur = j.rows;
    stats.lookupRows = lookupRows.length;
    stats.rowsMatchedInLookup = j.matched;
    stats.removedByInnerJoin = before - cur.length;
  }

  const keyOpts = { ignoreCase: !!o.ignoreCase, trim: o.trimWhitespace !== false };
  if (o.dedupe) {
    const before = cur.length;
    cur = dedupe(cur, { fields: o.dedupeFields || [], keep: o.keepDuplicate || 'first', ...keyOpts });
    stats.duplicatesRemoved = before - cur.length;
  }

  let newHashes = [];
  if (o.onlyNew) {
    const before = cur.length;
    const seen = seenHashes || new Set();
    const fresh = [];
    for (const r of cur) {
      const h = hashKey(rowKey(r, o.dedupeFields || [], keyOpts));
      if (seen.has(h)) continue;
      fresh.push(r); newHashes.push(h);
    }
    cur = fresh;
    stats.alreadySeenInEarlierRuns = before - cur.length;
  }

  cur = sortRows(cur, o.sortBy, o.sortDirection || 'asc');
  if (o.maxRows && cur.length > o.maxRows) { stats.cutByMaxRows = cur.length - o.maxRows; cur = cur.slice(0, o.maxRows); newHashes = o.onlyNew ? cur.map((r) => hashKey(rowKey(r, o.dedupeFields || [], keyOpts))) : newHashes; }
  // Columns are shaped last, so filters, the join, de-duplication and sorting can all use columns that are then dropped.
  cur = shapeFields(cur, { keep: o.keepFields || [], drop: o.dropFields || [], rename: o.renameFields || {} });
  stats.rowsOut = cur.length;
  return { rows: cur, stats, newHashes };
}
