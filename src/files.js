// Reading and writing table files: CSV (any common delimiter), JSON, JSON Lines and Excel (.xlsx).
import { parse as parseCsv } from 'csv-parse/sync';
import { stringify as stringifyCsv } from 'csv-stringify/sync';
import ExcelJS from 'exceljs';

const isZip = (buf) => buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05);

/** Work out the file type from its name, its content type and its first bytes. */
export function detectFormat(buf, { name = '', contentType = '' } = {}) {
  const ext = (name.split('?')[0].split('#')[0].match(/\.([a-z0-9]+)$/i) || [])[1]?.toLowerCase() || '';
  if (isZip(buf)) return 'xlsx';
  if (ext === 'xls' || (buf.length > 7 && buf[0] === 0xd0 && buf[1] === 0xcf)) return 'xls-old';
  const head = buf.subarray(0, 2048).toString('utf8').replace(/^﻿/, '').trimStart();
  if (ext === 'jsonl' || ext === 'ndjson' || /ndjson|jsonl|jsonlines/.test(contentType)) return 'jsonl';
  if (ext === 'json' || /json/.test(contentType)) return head.startsWith('{') && /^\{[^\n]*\}\s*\n\s*\{/.test(head) ? 'jsonl' : 'json';
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt') return 'csv';
  if (head.startsWith('[')) return 'json';
  if (head.startsWith('{')) return /^\{[^\n]*\}\s*\n\s*\{/.test(head) ? 'jsonl' : 'json';
  return 'csv';
}

function guessDelimiter(textSample) {
  const firstLine = textSample.split(/\r?\n/).find((l) => l.trim() !== '') || '';
  let best = ',', bestCount = 0;
  for (const d of [',', ';', '\t', '|']) {
    // Count delimiters outside quotes on the header line.
    let count = 0, inQuotes = false;
    for (const ch of firstLine) { if (ch === '"') inQuotes = !inQuotes; else if (ch === d && !inQuotes) count++; }
    if (count > bestCount) { best = d; bestCount = count; }
  }
  return best;
}

function rowsFromJsonValue(v, label) {
  if (Array.isArray(v)) return v.map((x) => (x !== null && typeof x === 'object' && !Array.isArray(x) ? x : { value: x }));
  if (v && typeof v === 'object') {
    // A wrapper object such as {"items": [...]} or {"data": [...]}: use its only list of objects.
    const lists = Object.entries(v).filter(([, x]) => Array.isArray(x) && x.length > 0 && x.every((y) => y && typeof y === 'object'));
    if (lists.length === 1) return lists[0][1];
    return [v];
  }
  throw new Error(`${label}: the JSON is not a list of rows or an object.`);
}

const cellValue = (v) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'object') {
    if ('result' in v) return cellValue(v.result);           // formula cell: use its last calculated value
    if ('text' in v) return String(v.text);                  // hyperlink cell
    if (Array.isArray(v.richText)) return v.richText.map((p) => p.text).join('');
    if ('error' in v) return null;
    return String(v);
  }
  return v;
};

/** Parse one file into rows. `label` is used in error messages so the user knows which input failed. */
export async function parseFile(buf, { name = '', contentType = '', sheet = '', label = name || 'file' } = {}) {
  const format = detectFormat(buf, { name, contentType });
  if (buf.length === 0) throw new Error(`${label}: the file is empty.`);
  if (format === 'xls-old') throw new Error(`${label}: this is an old-style .xls file. Save it as .xlsx or .csv and try again.`);
  if (format === 'xlsx') {
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(buf); } catch (e) { throw new Error(`${label}: could not open it as an Excel .xlsx file (${e.message}).`); }
    const ws = sheet ? wb.getWorksheet(sheet) || wb.worksheets.find((w) => w.name.toLowerCase() === String(sheet).toLowerCase()) : wb.worksheets[0];
    if (!ws) throw new Error(`${label}: there is no sheet named "${sheet}". Sheets in this file: ${wb.worksheets.map((w) => w.name).join(', ')}.`);
    const rows = [];
    let header = null;
    ws.eachRow({ includeEmpty: false }, (row) => {
      const values = [];
      row.eachCell({ includeEmpty: true }, (cell, col) => { values[col - 1] = cellValue(cell.value); });
      if (!header) { header = values.map((h, i) => (h === null || h === undefined || String(h).trim() === '' ? `column${i + 1}` : String(h).trim())); return; }
      const o = {};
      let any = false;
      header.forEach((h, i) => { const v = values[i] ?? null; if (v !== null && v !== '') any = true; o[h] = v; });
      if (any) rows.push(o);
    });
    return { rows, format };
  }
  const textContent = buf.toString('utf8').replace(/^﻿/, '');
  if (format === 'json') {
    let v;
    try { v = JSON.parse(textContent); } catch (e) { throw new Error(`${label}: the JSON could not be read (${e.message}).`); }
    return { rows: rowsFromJsonValue(v, label), format };
  }
  if (format === 'jsonl') {
    const rows = [];
    textContent.split(/\r?\n/).forEach((line, i) => {
      if (!line.trim()) return;
      try { const v = JSON.parse(line); rows.push(v && typeof v === 'object' && !Array.isArray(v) ? v : { value: v }); } catch (e) { throw new Error(`${label}: line ${i + 1} is not valid JSON (${e.message}).`); }
    });
    return { rows, format };
  }
  try {
    const rows = parseCsv(textContent, { columns: (h) => h.map((c, i) => (String(c).trim() === '' ? `column${i + 1}` : String(c).trim())), delimiter: guessDelimiter(textContent.slice(0, 20000)), skip_empty_lines: true, relax_column_count: true, relax_quotes: true, trim: false });
    return { rows, format };
  } catch (e) { throw new Error(`${label}: the CSV could not be read (${e.message}).`); }
}

/** Flatten nested objects to "a.b" columns so a row fits a spreadsheet. Lists are written as JSON text. */
export function flattenRow(row, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(row)) {
    const name = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) flattenRow(v, name, out);
    else out[name] = Array.isArray(v) ? JSON.stringify(v) : v instanceof Date ? v.toISOString() : v;
  }
  return out;
}

/** Every column that appears in any row, in first-seen order. */
export function columnsOf(flatRows) {
  const cols = new Set();
  for (const r of flatRows) for (const k of Object.keys(r)) cols.add(k);
  return [...cols];
}

// A cell that starts with = + - or @ can run as a formula when the file is opened in a spreadsheet.
// Prefixing an apostrophe is the standard defence. Plain numbers such as -5 are left alone.
const safeCell = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) && Number.isNaN(Number(v)) ? `'${v}` : v);

export function toCsv(rows, { guardFormulas = true } = {}) {
  const flat = rows.map((r) => flattenRow(r));
  const columns = columnsOf(flat);
  if (columns.length === 0) return '';
  return stringifyCsv(flat.map((r) => columns.map((c) => { const v = r[c] ?? ''; return guardFormulas ? safeCell(v) : v; })), { header: true, columns, bom: true });
}

export async function toXlsx(rows, { sheetName = 'Data' } = {}) {
  const flat = rows.map((r) => flattenRow(r));
  const columns = columnsOf(flat);
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  if (columns.length) {
    ws.columns = columns.map((c) => ({ header: c, key: c, width: Math.min(60, Math.max(10, c.length + 2)) }));
    // Values are written as plain values (never as formulas), with long text cut to Excel's cell limit.
    for (const r of flat) ws.addRow(columns.map((c) => { const v = r[c]; return typeof v === 'string' && v.length > 32767 ? v.slice(0, 32767) : v ?? null; }));
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export const toJson = (rows) => JSON.stringify(rows, null, 2);
export const toJsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');

export const FORMATS = {
  csv: { key: 'OUTPUT.csv', contentType: 'text/csv; charset=utf-8', make: (rows) => toCsv(rows) },
  xlsx: { key: 'OUTPUT.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', make: (rows) => toXlsx(rows) },
  json: { key: 'OUTPUT.json', contentType: 'application/json; charset=utf-8', make: (rows) => toJson(rows) },
  jsonl: { key: 'OUTPUT.jsonl', contentType: 'application/x-ndjson; charset=utf-8', make: (rows) => toJsonl(rows) },
};
