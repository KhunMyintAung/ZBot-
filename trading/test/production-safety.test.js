import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { checkDay } from '../src/risk.js';
import { accountFingerprint, bindAccount, validateFuturesPositions } from '../src/safety.js';
import { writeJsonAtomic } from '../src/persistence.js';
import { acquireLock } from '../src/control.js';
import { STATE_DIR } from '../src/config.js';

const rules = { BTCUSDT: { stepSize: 0.001 } };

test('configuration accepts defaults and rejects invalid interval/strategy/risk limits', () => {
  assert.equal(loadConfig({}).mode, 'paper');
  assert.throws(() => loadConfig({ interval: '7m' }), /INTERVAL/);
  assert.throws(() => loadConfig({ strategy: 'not-a-strategy' }), /STRATEGY/);
  assert.throws(() => loadConfig({ risk: 3 }), /RISK_PCT/);
  assert.throws(() => loadConfig({ 'max-open': 0 }), /MAX_OPEN_POSITIONS/);
  assert.throws(() => loadConfig({ 'trend-exit': 'unknown' }), /TREND_EXIT/);
});

test('malformed numeric environment values fail fast instead of silently using a default', () => {
  const old = process.env.POLL_SECONDS;
  process.env.POLL_SECONDS = 'twenty';
  try { assert.throws(() => loadConfig({}), /POLL_SECONDS must be a finite number/); }
  finally {
    if (old === undefined) delete process.env.POLL_SECONDS;
    else process.env.POLL_SECONDS = old;
  }
});

test('daily risk gate enforces loss, trade count, and invalid-equity fail-closed behavior', () => {
  const cfg = { dailyLossPct: 3, maxTradesPerDay: 2 };
  const day = {};
  assert.equal(checkDay(day, cfg, 1000, Date.UTC(2026, 0, 1)).ok, true);
  day.trades = 2;
  assert.match(checkDay(day, cfg, 1000, Date.UTC(2026, 0, 1)).reason, /max 2/);
  day.trades = 0;
  assert.equal(checkDay(day, cfg, 965, Date.UTC(2026, 0, 1)).justHalted, true);
  assert.equal(checkDay(day, cfg, 965, Date.UTC(2026, 0, 1)).ok, false);
  assert.equal(checkDay({}, cfg, 0, Date.UTC(2026, 0, 2)).ok, false);
  assert.equal(checkDay({}, cfg, Number.NaN, Date.UTC(2026, 0, 2)).ok, false);
});

test('account fingerprint binds state to the configured API key without storing the key', () => {
  const fp = accountFingerprint('api-key-one');
  assert.equal(fp.length, 24);
  assert.notEqual(fp, accountFingerprint('api-key-two'));
  const state = { positions: {} };
  assert.equal(bindAccount(state, 'api-key-one'), fp);
  assert.equal(state.accountFingerprint, fp);
  assert.throws(() => bindAccount(state, 'api-key-two'), /different Binance API key/);
  assert.throws(() => bindAccount({ positions: { BTCUSDT: { qty: 1 } } }, 'api-key-one'), /no account fingerprint/);
});

test('Futures reconciliation rejects hedge mode, unmanaged positions and state mismatches', () => {
  assert.equal(validateFuturesPositions({ symbols: ['BTCUSDT'], positions: {}, exchangePositions: [], rules }), true);
  assert.throws(() => validateFuturesPositions({ symbols: ['BTCUSDT'], positions: {}, exchangePositions: [], dualSidePosition: true, rules }), /Hedge Mode/);
  assert.throws(() => validateFuturesPositions({ symbols: ['BTCUSDT'], positions: {}, exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '1' }], rules }), /local state has none/);
  assert.throws(() => validateFuturesPositions({ symbols: ['BTCUSDT'], positions: {}, exchangePositions: [{ symbol: 'ETHUSDT', positionAmt: '1' }], rules }), /Unmanaged/);
  assert.throws(() => validateFuturesPositions({ symbols: ['BTCUSDT'], positions: { BTCUSDT: { side: 'short', qty: 1 } }, exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '1' }], rules }), /side mismatch/);
  assert.throws(() => validateFuturesPositions({ symbols: ['BTCUSDT'], positions: { BTCUSDT: { side: 'long', qty: 2 } }, exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '1' }], rules }), /quantity mismatch/);
  assert.equal(validateFuturesPositions({ symbols: ['BTCUSDT'], positions: { BTCUSDT: { side: 'long', qty: 1 } }, exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '1' }], rules }), true);
});

test('atomic JSON persistence writes valid state with restrictive permissions and cleans temp files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbot-state-'));
  try {
    const file = path.join(dir, 'portfolio.json');
    writeJsonAtomic(file, { positions: {}, risk: 'ok' });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { positions: {}, risk: 'ok' });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['portfolio.json']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PID lock is exclusive and stale locks can be replaced', () => {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const lockFile = path.join(STATE_DIR, 'bot.pid');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 2147483647, started: 1 }));
  const release = acquireLock({ mode: 'test', market: 'futures' });
  try {
    assert.throws(() => acquireLock({ mode: 'test', market: 'futures' }), /Another bot is already running/);
  } finally { release(); }
  fs.writeFileSync(lockFile, '');
  assert.throws(() => acquireLock({ mode: 'test', market: 'futures' }), /just created/);
  fs.rmSync(lockFile, { force: true });
});
