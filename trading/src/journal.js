// Skill v1.1 journal export: one row per trade lifecycle, exact field order,
// decimal strings, nulls for unknown values (never fabricated).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const JOURNAL_FIELDS = [
  'trade_id', 'mode', 'status', 'venue', 'symbol', 'product', 'side',
  'account_currency', 'quantity_unit', 'created_at_utc', 'updated_at_utc',
  'opened_at_utc', 'closed_at_utc', 'planned_quantity', 'filled_entry_quantity',
  'filled_exit_quantity', 'entry_vwap', 'exit_vwap', 'initial_stop_price',
  'initial_risk_account_ccy', 'gross_realized_pnl_account_ccy', 'fees_account_ccy',
  'carry_account_ccy', 'net_realized_pnl_account_ccy', 'realized_r', 'notes',
];

// RFC4180-ish parser handling quoted cells, doubled quotes and CRLF.
export function parseCsv(text) {
  const rows = [];
  let row = [], cur = '', q = false;
  const src = String(text ?? '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"' && src[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else cur += ch;
  }
  if (cur !== '' || row.length) { row.push(cur); if (row.some((c) => c !== '')) rows.push(row); }
  if (rows.length < 2) return [];
  const head = rows[0];
  return rows.slice(1).map((cells) => Object.fromEntries(head.map((h, i) => [h, cells[i] ?? ''])));
}

const dec = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : null;
};
const iso = (v) => {
  if (!v) return null;
  const t = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const stableId = (...parts) => 'zb-' + crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);

function row(partial) {
  const out = Object.fromEntries(JOURNAL_FIELDS.map((f) => [f, null]));
  Object.assign(out, partial);
  out.created_at_utc ??= out.opened_at_utc;
  out.updated_at_utc ??= out.closed_at_utc ?? out.opened_at_utc;
  if (out.net_realized_pnl_account_ccy != null && Number(out.initial_risk_account_ccy) > 0) {
    out.realized_r = dec(Number(out.net_realized_pnl_account_ccy) / Number(out.initial_risk_account_ccy));
  }
  return out;
}

// Map existing crypto journal.csv rows (notify.js format).
export function cryptoJournalRows(text) {
  return parseCsv(text).map((r) => {
    const closeId = /\[zbclose:([^\]]+)\]/.exec(r.entry_reason ?? '')?.[1];
    const pnl = dec(r.pnl_usdt);
    const risk = Number(r.R) !== 0 && pnl != null ? dec(Math.abs(Number(pnl) / Number(r.R))) : null;
    return row({
      trade_id: closeId ? `zb-${closeId}` : stableId('crypto', r.opened, r.closed, r.symbol, r.entry, r.exit, r.qty),
      mode: r.mode || null, status: 'CLOSED', venue: 'Binance',
      symbol: r.symbol || null, product: r.market === 'futures' ? 'USD-M perpetual' : 'spot',
      side: r.side || null, account_currency: 'USDT', quantity_unit: (r.symbol ?? '').replace(/USDT$/, '') || null,
      opened_at_utc: iso(r.opened), closed_at_utc: iso(r.closed),
      planned_quantity: dec(r.qty), filled_entry_quantity: dec(r.qty), filled_exit_quantity: dec(r.qty),
      entry_vwap: dec(r.entry), exit_vwap: dec(r.exit), initial_stop_price: dec(r.sl),
      initial_risk_account_ccy: risk,
      // Old journal PnL is net of modeled fees; gross/fees/carry unknown.
      net_realized_pnl_account_ccy: pnl,
      notes: [r.strategy, r.exit_reason, (r.entry_reason ?? '').replace(/\s*\[zbclose:[^\]]+\]/, '')].filter(Boolean).join(' · ') || null,
    });
  });
}

// Map existing Forex journal.csv rows (forex.js format).
export function forexJournalRows(text) {
  return parseCsv(text).map((r) => row({
    trade_id: stableId('forex', r.closed_at, r.symbol, r.entry, r.exit, r.qty),
    mode: 'paper', status: 'CLOSED', venue: 'Yahoo Finance public data (paper simulation)',
    symbol: r.symbol || null, product: r.symbol === 'XAUUSD' ? 'gold (GC futures proxy)' : 'spot forex (simulated)',
    side: r.side || null, account_currency: 'USD', quantity_unit: 'units',
    opened_at_utc: null, closed_at_utc: iso(r.closed_at), created_at_utc: iso(r.closed_at),
    planned_quantity: dec(r.qty), filled_entry_quantity: dec(r.qty), filled_exit_quantity: dec(r.qty),
    entry_vwap: dec(r.entry), exit_vwap: dec(r.exit),
    net_realized_pnl_account_ccy: dec(r.pnl_usd),
    notes: [r.why, r.reason, 'swap UNVERIFIED (Yahoo has no broker swap)'].filter(Boolean).join(' · '),
  }));
}

export function collectJournal({ stateDir }) {
  const read = (f) => (fs.existsSync(path.join(stateDir, f)) ? fs.readFileSync(path.join(stateDir, f), 'utf8') : '');
  const rows = [...cryptoJournalRows(read('journal.csv')), ...forexJournalRows(read('forex-journal.csv'))];
  rows.sort((a, b) => String(a.created_at_utc).localeCompare(String(b.created_at_utc)) || a.trade_id.localeCompare(b.trade_id));
  const ids = new Set();
  for (const r of rows) {
    if (ids.has(r.trade_id)) throw new Error(`Duplicate trade_id in journal export: ${r.trade_id}`);
    ids.add(r.trade_id);
    for (const f of JOURNAL_FIELDS) if (!(f in r)) throw new Error(`Journal row missing field ${f}`);
  }
  return rows;
}

const NUMERIC = new Set(JOURNAL_FIELDS.filter((f) => /quantity|vwap|price|risk|pnl|fees|carry|realized_r/.test(f)));
export function journalCsv(rows) {
  const cell = (f, v) => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (!NUMERIC.has(f) && (/^[\t\r\n]/.test(s) || /^\s*[=+\-@']/.test(s))) s = "'" + s; // formula-injection guard
    return /[",\r\n]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
  };
  return [JOURNAL_FIELDS.join(','), ...rows.map((r) => JOURNAL_FIELDS.map((f) => cell(f, r[f])).join(','))].join('\r\n') + '\r\n';
}
export const journalJson = (rows) => JSON.stringify({ schema_version: '1.0', trades: rows }, null, 2) + '\n';

export function exportJournal({ stateDir, outDir, format = 'csv', date = new Date() }) {
  const rows = collectJournal({ stateDir });
  const day = date.toISOString().slice(0, 10);
  const file = path.join(outDir, `zbot-journal-${day}.${format}`);
  const body = format === 'json' ? journalJson(rows) : journalCsv(rows);
  fs.mkdirSync(outDir, { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file); // replace only after full validation above
  return { file, rows: rows.length };
}
