// Merge, de-duplicate, filter, join and convert tables: Apify datasets, CSV, JSON, JSON Lines and Excel files.
// Everything it reads is supplied by the person running it. It contacts no other site.
import { Actor, log } from 'apify';
import { runPipeline, validateOptions } from './tidy.js';
import { parseFile, FORMATS } from './files.js';

const MAX_FILE_BYTES = 150 * 1024 * 1024;
const PAGE = 5000;
const ROW_EVENT = 'apify-default-dataset-item';
const READ_EVENT = 'rows-read-1k';

/** Stop the run with a message the user can act on. Shown as the run's status and in the log. */
async function failWith(message) {
  log.error(message);
  await Actor.fail(message);
}

const asList = (v) => (v == null || v === '' ? [] : Array.isArray(v) ? v : [v]);
const clean = (list) => asList(list).map((s) => (typeof s === 'string' ? s.trim() : s)).filter((s) => s !== '' && s != null);

async function readDataset(idOrName, label) {
  let ds;
  try { ds = await Actor.openDataset(String(idOrName).trim()); } catch (e) { throw new Error(`${label}: could not open dataset "${idOrName}" (${e.message}). Check the ID or name, and that it was picked in the input so this run is allowed to read it.`); }
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    let page;
    try { page = await ds.getData({ offset, limit: PAGE, clean: true }); } catch (e) { throw new Error(`${label}: could not read dataset "${idOrName}" (${e.message}).`); }
    rows.push(...page.items);
    if (page.items.length < PAGE) break;
  }
  return rows;
}

async function download(url, label) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`${label}: "${url}" is not a valid link. It should start with https://`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error(`${label}: only http and https links can be read.`);
  const get = (headers = {}) => fetch(u, { headers, redirect: 'follow', signal: AbortSignal.timeout(120000) });
  let res;
  try {
    res = await get();
    // A file uploaded through the input form lives in the user's own Apify storage; retry with this run's own token there, and only there.
    if ((res.status === 401 || res.status === 403 || res.status === 404) && u.hostname === 'api.apify.com' && process.env.APIFY_TOKEN) res = await get({ Authorization: `Bearer ${process.env.APIFY_TOKEN}` });
  } catch (e) { throw new Error(`${label}: could not download ${u.hostname}${u.pathname} (${e.cause?.code || e.message}).`); }
  if (!res.ok) throw new Error(`${label}: the server answered ${res.status} for ${u.hostname}${u.pathname}. Check that the link is public and still valid.`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > MAX_FILE_BYTES) throw new Error(`${label}: the file is ${(declared / 1048576).toFixed(0)} MB. The limit is ${MAX_FILE_BYTES / 1048576} MB per file.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_FILE_BYTES) throw new Error(`${label}: the file is larger than ${MAX_FILE_BYTES / 1048576} MB.`);
  const disposition = res.headers.get('content-disposition') || '';
  const named = (disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i) || [])[1];
  return { buf, name: named ? decodeURIComponent(named) : decodeURIComponent(u.pathname.split('/').pop() || ''), contentType: res.headers.get('content-type') || '' };
}

async function readFileUrl(url, label, sheet) {
  const { buf, name, contentType } = await download(url, label);
  const { rows, format } = await parseFile(buf, { name, contentType, sheet, label });
  return { rows, format, name };
}

function inlineRows(v, label) {
  if (v == null) return [];
  if (!Array.isArray(v)) throw new Error(`${label} must be a list of rows, for example [{"name": "A"}, {"name": "B"}].`);
  return v.map((x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : { value: x }));
}

await Actor.init();
try {
  const input = (await Actor.getInput()) || {};
  const datasets = clean(input.datasets);
  const fileUrls = clean(input.fileUrls);
  const lookupDataset = typeof input.lookupDataset === 'string' ? input.lookupDataset.trim() : '';
  const lookupFileUrl = typeof input.lookupFileUrl === 'string' ? input.lookupFileUrl.trim() : '';
  const hasLookup = !!(lookupDataset || lookupFileUrl || (Array.isArray(input.lookupRows) && input.lookupRows.length));

  const options = {
    filters: input.filters, filterMode: input.filterMode,
    dedupe: input.dedupe !== false, dedupeFields: clean(input.dedupeFields), keepDuplicate: input.keepDuplicate,
    ignoreCase: !!input.ignoreCase, trimWhitespace: input.trimWhitespace !== false,
    onlyNew: !!input.onlyNew,
    joinKey: typeof input.joinKey === 'string' ? input.joinKey.trim() : '', joinKeyLookup: typeof input.joinKeyLookup === 'string' ? input.joinKeyLookup.trim() : '',
    joinType: input.joinType, joinPrefix: input.joinPrefix || '',
    keepFields: clean(input.keepFields), dropFields: clean(input.dropFields), renameFields: input.renameFields,
    sortBy: typeof input.sortBy === 'string' ? input.sortBy.trim() : '', sortDirection: input.sortDirection,
    maxRows: input.maxRows ?? 0, hasLookup,
  };

  // 1. Check the settings before reading anything, and report every problem at once.
  const problems = validateOptions(options);
  if (datasets.length === 0 && fileUrls.length === 0 && !(Array.isArray(input.rows) && input.rows.length)) problems.unshift('Nothing to read. Pick at least one dataset, add at least one file, or paste rows.');
  const outputFormats = clean(input.outputFormats).map((f) => String(f).toLowerCase());
  for (const f of outputFormats) if (!FORMATS[f]) problems.push(`"${f}" is not an output file format. Use any of: ${Object.keys(FORMATS).join(', ')}.`);
  if (problems.length) { await failWith(`The input needs fixing:\n- ${problems.join('\n- ')}`); }

  // 2. Read every source, in the order given: datasets, then files, then pasted rows.
  const sources = [];
  let rows = [];
  const add = (name, list) => {
    sources.push({ source: name, rows: list.length });
    if (input.addSourceColumn) for (const r of list) r._source = name;
    rows = rows.concat(list);
  };
  for (const [i, id] of datasets.entries()) add(`dataset:${id}`, await readDataset(id, `Dataset ${i + 1}`));
  for (const [i, url] of fileUrls.entries()) { const f = await readFileUrl(url, `File ${i + 1}`, input.sheetName); add(f.name || `file ${i + 1}`, f.rows); }
  if (Array.isArray(input.rows) && input.rows.length) add('pasted rows', inlineRows(input.rows, '"rows"'));

  let lookupRows = null;
  if (hasLookup) {
    lookupRows = [];
    if (lookupDataset) lookupRows.push(...await readDataset(lookupDataset, 'Lookup dataset'));
    if (lookupFileUrl) lookupRows.push(...(await readFileUrl(lookupFileUrl, 'Lookup file', input.lookupSheetName)).rows);
    lookupRows.push(...inlineRows(input.lookupRows, '"lookupRows"'));
  }

  // 3. "Only new rows": remember what earlier runs already returned, in a named store that belongs to this user.
  let seenHashes = null, stateStore = null;
  const stateName = `tidy-seen-${String(input.memoryName || 'default').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'default'}`;
  if (options.onlyNew) {
    stateStore = await Actor.openKeyValueStore(stateName);
    const saved = await stateStore.getValue('SEEN');
    seenHashes = new Set(typeof saved === 'string' ? saved.split('\n').filter(Boolean) : []);
    if (input.resetMemory) seenHashes = new Set();
  }

  // 4. Reading is charged per 1,000 rows (pay-per-event runs only), because the platform bills the maker for every row read.
  const rowsRead = rows.length + (lookupRows ? lookupRows.length : 0);
  const readUnits = Math.ceil(rowsRead / 1000);
  if (readUnits > 0) {
    // Check the user's limit BEFORE charging, so a run whose limit cannot cover the reading is stopped without being charged for it.
    let affordable = Infinity;
    try { const cm = Actor.getChargingManager(); if (cm.getPricingInfo().isPayPerEvent) affordable = cm.calculateMaxEventChargeCountWithinLimit(READ_EVENT); } catch { /* not a pay-per-event run */ }
    if (Number.isFinite(affordable) && affordable < readUnits) {
      await failWith(`Your maximum charge for this run does not cover reading ${rowsRead} rows. Raise the limit or read fewer rows. Nothing was returned and the reading was not charged.`);
    }
    let charged = null;
    try { charged = await Actor.charge({ eventName: READ_EVENT, count: readUnits }); } catch (e) { log.debug(`read charge skipped: ${e.message}`); }
    if (charged && charged.eventChargeLimitReached && (charged.chargedCount ?? readUnits) < readUnits) {
      await failWith(`Your maximum charge for this run does not cover reading ${rowsRead} rows. Raise the limit or read fewer rows. Nothing was returned.`);
    }
  }

  // 5. Do the work.
  const { rows: out, stats, newHashes } = runPipeline(rows, options, { lookupRows, seenHashes });

  // 6. Never charge past the limit the user set for this run.
  let toPush = out;
  let cutByChargeLimit = 0;
  try {
    const charging = Actor.getChargingManager();
    if (charging.getPricingInfo().isPayPerEvent) {
      const allowed = charging.calculateMaxEventChargeCountWithinLimit(ROW_EVENT);
      if (Number.isFinite(allowed) && allowed < out.length) { cutByChargeLimit = out.length - allowed; toPush = out.slice(0, Math.max(0, allowed)); }
    }
  } catch { /* not a pay-per-event run (for example a local run) */ }

  for (let i = 0; i < toPush.length; i += 1000) await Actor.pushData(toPush.slice(i, i + 1000));

  const files = [];
  for (const f of outputFormats) {
    const spec = FORMATS[f];
    await Actor.setValue(spec.key, await spec.make(toPush), { contentType: spec.contentType });
    files.push(spec.key);
  }

  if (options.onlyNew && stateStore) {
    const pushed = new Set(newHashes.slice(0, toPush.length));
    const all = [...seenHashes, ...pushed];
    // Keep the newest two million keys so the memory cannot grow without bound.
    await stateStore.setValue('SEEN', all.slice(-2_000_000).join('\n'), { contentType: 'text/plain; charset=utf-8' });
  }

  const summary = { ...stats, rowsOut: toPush.length, sources, files, ...(cutByChargeLimit ? { notReturnedBecauseOfYourMaxCharge: cutByChargeLimit } : {}), ...(options.onlyNew ? { memoryName: stateName } : {}) };
  await Actor.setValue('SUMMARY', summary);
  const parts = [`${stats.rowsIn} rows read from ${sources.length} source(s)`];
  if (stats.removedByFilters) parts.push(`${stats.removedByFilters} removed by filters`);
  if (stats.duplicatesRemoved) parts.push(`${stats.duplicatesRemoved} duplicates removed`);
  if (stats.alreadySeenInEarlierRuns) parts.push(`${stats.alreadySeenInEarlierRuns} already returned by earlier runs`);
  if (stats.removedByInnerJoin) parts.push(`${stats.removedByInnerJoin} without a lookup match`);
  if (stats.cutByMaxRows) parts.push(`${stats.cutByMaxRows} over your row limit`);
  if (cutByChargeLimit) parts.push(`${cutByChargeLimit} not returned because of your max charge for this run`);
  const message = `${parts.join(', ')}. ${toPush.length} rows returned${files.length ? `, also saved as ${files.join(', ')}` : ''}.`;
  log.info(message);
  await Actor.exit(message);
} catch (e) {
  await failWith(e.message || String(e));
}
