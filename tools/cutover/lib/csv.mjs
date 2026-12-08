// Minimal RFC 4180 CSV reader and writer (no dependencies). Values are strings; a header row is required.
import { readFileSync, writeFileSync } from 'node:fs';

/** Parse CSV text into rows of cells. Handles quoted cells, doubled quotes, CRLF and a UTF-8 BOM. */
export function parseCsv(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (quoted) throw new Error('CSV ends inside a quoted cell');
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/**
 * Read a CSV file into `{ headers, records }`. Each record is `{ line, data }`: `line` is the 1-based line number in
 * the file (the header is line 1) and `data` maps header to the trimmed cell value.
 */
export function readCsv(path) {
  const rows = parseCsv(readFileSync(path, 'utf8'));
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const records = rows.slice(1).map((cells, i) => {
    const data = {};
    headers.forEach((h, j) => (data[h] = (cells[j] ?? '').trim()));
    return { line: i + 2, data, extraCells: cells.length > headers.length };
  });
  return { headers, records };
}

const quote = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(headers, rows) {
  return [headers.map(quote).join(','), ...rows.map((r) => headers.map((h) => quote(r[h])).join(','))].join(
    '\n',
  );
}

export function writeCsv(path, headers, rows) {
  writeFileSync(path, `${toCsv(headers, rows)}\n`);
}
