import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPipeline, dedupe, applyFilters, joinRows, shapeFields, sortRows, validateOptions, rowKey } from '../src/tidy.js';
import { parseFile, toCsv, toXlsx, toJsonl, detectFormat } from '../src/files.js';

const people = [
  { email: 'ana@example.com', name: 'Ana', plan: 'pro', spend: 120 },
  { email: 'ANA@example.com ', name: 'Ana P.', plan: 'pro', spend: 120 },
  { email: 'ben@example.com', name: 'Ben', plan: 'free', spend: 0 },
  { email: 'cy@example.com', name: 'Cy', plan: 'pro', spend: '45' },
];

test('dedupe by a column: case and spaces only matter when asked', () => {
  assert.equal(dedupe(people, { fields: ['email'] }).length, 4);
  const d = dedupe(people, { fields: ['email'], ignoreCase: true });
  assert.deepEqual(d.map((r) => r.name), ['Ana', 'Ben', 'Cy']);
  assert.deepEqual(dedupe(people, { fields: ['email'], ignoreCase: true, keep: 'last' }).map((r) => r.name), ['Ana P.', 'Ben', 'Cy']);
});

test('dedupe on whole rows ignores key order', () => {
  assert.equal(dedupe([{ a: 1, b: 2 }, { b: 2, a: 1 }, { a: 1, b: 3 }]).length, 2);
  assert.equal(rowKey({ a: { x: 1, y: 2 } }, []), rowKey({ a: { y: 2, x: 1 } }, []));
});

test('filters: numbers compare as numbers, text ignores case, empty checks', () => {
  assert.deepEqual(applyFilters(people, [{ field: 'spend', op: '>', value: 50 }]).map((r) => r.name), ['Ana', 'Ana P.']);
  assert.deepEqual(applyFilters(people, [{ field: 'spend', op: '<=', value: '45' }]).map((r) => r.name), ['Ben', 'Cy']);
  assert.equal(applyFilters(people, [{ field: 'plan', op: '=', value: 'PRO' }]).length, 3);
  assert.equal(applyFilters(people, [{ field: 'plan', op: '=', value: 'PRO', ignoreCase: false }]).length, 0);
  assert.equal(applyFilters(people, [{ field: 'plan', op: 'in', value: ['free', 'trial'] }]).length, 1);
  assert.equal(applyFilters(people, [{ field: 'name', op: 'matches', value: '^an' }]).length, 2);
  assert.equal(applyFilters([{ a: '' }, { a: null }, { b: 1 }, { a: 'x' }], [{ field: 'a', op: 'is empty' }]).length, 3);
  assert.equal(applyFilters(people, [{ field: 'plan', op: '=', value: 'free' }, { field: 'spend', op: '>', value: 100 }], 'any').length, 3);
  assert.deepEqual(applyFilters([{ a: { b: 5 } }, { a: { b: 1 } }], [{ field: 'a.b', op: '>=', value: 5 }]), [{ a: { b: 5 } }]);
});

test('join adds columns from the lookup table and never overwrites', () => {
  const lookup = [{ email: 'ana@example.com', country: 'PT', name: 'SHOULD NOT WIN' }, { email: 'cy@example.com', country: 'DE' }];
  const { rows, matched } = joinRows(people, lookup, { leftKey: 'email', rightKey: 'email' });
  assert.equal(matched, 3);                       // the join ignores case and spaces by default
  assert.equal(rows[0].country, 'PT'); assert.equal(rows[0].name, 'Ana'); assert.equal(rows[2].country, undefined);
  assert.equal(joinRows(people, lookup, { leftKey: 'email', rightKey: 'email', type: 'inner' }).rows.length, 3);
  const pre = joinRows(people, lookup, { leftKey: 'email', rightKey: 'email', prefix: 'crm_' }).rows[0];
  assert.equal(pre.crm_name, 'SHOULD NOT WIN'); assert.equal(pre.crm_email, 'ana@example.com');
});

test('columns: keep sets order, then drop, then rename', () => {
  assert.deepEqual(shapeFields(people, { keep: ['name', 'email'], rename: { email: 'mail' } })[2], { name: 'Ben', mail: 'ben@example.com' });
  assert.deepEqual(Object.keys(shapeFields(people, { drop: ['plan', 'spend'] })[0]), ['email', 'name']);
});

test('sort: numeric, descending, empties last, stable', () => {
  assert.deepEqual(sortRows(people, 'spend', 'desc').map((r) => r.name), ['Ana', 'Ana P.', 'Cy', 'Ben']);
  assert.deepEqual(sortRows([{ n: 2 }, { n: null }, { n: 10 }, {}], 'n').map((r) => r.n), [2, 10, null, undefined]);
});

test('pipeline: filter, dedupe, sort, limit, shape, with honest counts', () => {
  const { rows, stats } = runPipeline(people, { filters: [{ field: 'plan', op: '=', value: 'pro' }], dedupe: true, dedupeFields: ['email'], ignoreCase: true, sortBy: 'spend', maxRows: 1, keepFields: ['name'] });
  assert.deepEqual(rows, [{ name: 'Cy' }]);
  assert.deepEqual({ in: stats.rowsIn, f: stats.removedByFilters, d: stats.duplicatesRemoved, cut: stats.cutByMaxRows, out: stats.rowsOut }, { in: 4, f: 1, d: 1, cut: 1, out: 1 });
});

test('only new: a second run returns just the rows the first did not', () => {
  const o = { dedupe: true, dedupeFields: ['email'], ignoreCase: true, onlyNew: true };
  const first = runPipeline(people.slice(0, 3), o, { seenHashes: new Set() });
  assert.equal(first.rows.length, 2); assert.equal(first.newHashes.length, 2);
  const second = runPipeline(people, o, { seenHashes: new Set(first.newHashes) });
  assert.deepEqual(second.rows.map((r) => r.name), ['Cy']);
  assert.equal(second.stats.alreadySeenInEarlierRuns, 2);
  // with a row limit, only the rows actually returned are remembered
  const limited = runPipeline(people, { ...o, maxRows: 1 }, { seenHashes: new Set() });
  assert.equal(limited.newHashes.length, 1);
});

test('bad settings are reported in plain words, all at once', () => {
  const p = validateOptions({ filters: [{ field: 'a', op: 'like', value: 1 }, { op: '=' }, { field: 'a', op: 'in', value: 'x' }, { field: 'a', op: 'matches', value: '(' }], keepDuplicate: 'middle', hasLookup: true, maxRows: -1 });
  assert.equal(p.length, 7);
  assert.match(p[0], /Filter 1 uses the operator "like"/);
  assert.match(p.join('\n'), /"joinKey" is empty/);
  assert.deepEqual(validateOptions({ filters: [{ field: 'a', op: '>', value: 1 }], hasLookup: false }), []);
});

test('files: CSV with semicolons and a byte-order mark, quoted commas', async () => {
  const { rows, format } = await parseFile(Buffer.from('﻿name;city;note\nAna;"Porto; north";"a,b"\nBen;Faro;\n'), { name: 'people.csv' });
  assert.equal(format, 'csv');
  assert.deepEqual(rows, [{ name: 'Ana', city: 'Porto; north', note: 'a,b' }, { name: 'Ben', city: 'Faro', note: '' }]);
});

test('files: JSON list, wrapped JSON, JSON Lines, detection without a file name', async () => {
  assert.equal((await parseFile(Buffer.from('[{"a":1},{"a":2}]'), {})).rows.length, 2);
  assert.deepEqual((await parseFile(Buffer.from('{"total":2,"items":[{"a":1},{"a":2}]}'), { name: 'x.json' })).rows, [{ a: 1 }, { a: 2 }]);
  assert.equal(detectFormat(Buffer.from('{"a":1}\n{"a":2}\n'), {}), 'jsonl');
  assert.deepEqual((await parseFile(Buffer.from('{"a":1}\n\n{"a":2}\n'), { name: 'x.jsonl' })).rows, [{ a: 1 }, { a: 2 }]);
  await assert.rejects(parseFile(Buffer.from('{"a":1}\n{oops}\n'), { name: 'x.jsonl', label: 'File 2' }), /File 2: line 2 is not valid JSON/);
  await assert.rejects(parseFile(Buffer.alloc(0), { name: 'x.csv', label: 'File 1' }), /File 1: the file is empty/);
});

test('files: Excel round trip, nested values flattened, named sheet errors', async () => {
  const data = [{ id: 1, who: { name: 'Ana', tags: ['a', 'b'] }, note: '=SUM(A1)' }, { id: 2, who: { name: 'Ben' }, extra: true }];
  const xlsx = await toXlsx(data);
  const { rows, format } = await parseFile(xlsx, { name: 'out.xlsx' });
  assert.equal(format, 'xlsx');
  assert.deepEqual(rows[0], { id: 1, 'who.name': 'Ana', 'who.tags': '["a","b"]', note: '=SUM(A1)', extra: null });
  assert.equal(rows[1].extra, true);
  await assert.rejects(parseFile(xlsx, { name: 'out.xlsx', sheet: 'Nope', label: 'File 1' }), /no sheet named "Nope". Sheets in this file: Data/);
});

test('files: CSV output has every column, and guards cells that would run as formulas', () => {
  const csv = toCsv([{ a: 1, b: '=1+1' }, { a: -5, c: '@x' }, { a: 'plain' }]);
  const lines = csv.replace(/^﻿/, '').trim().split('\n');
  assert.equal(lines[0], 'a,b,c');
  assert.equal(lines[1], "1,'=1+1,");
  assert.equal(lines[2], "-5,,'@x");
  assert.equal(toJsonl([{ a: 1 }, { a: 2 }]), '{"a":1}\n{"a":2}\n');
  assert.equal(toCsv([]), '');
});
