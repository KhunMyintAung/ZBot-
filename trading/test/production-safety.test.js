import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate every import that can touch state/data/.env. This must happen before
// importing application modules: the old test wrote the real state/bot.pid and
// could remove a running bot's lock if executed on the VPS.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zbot-p0-test-'));
process.env.ZBOT_STATE_DIR = path.join(TEST_ROOT, 'state');
process.env.ZBOT_DATA_DIR = path.join(TEST_ROOT, 'data');
process.env.ZBOT_ENV_FILE = path.join(TEST_ROOT, '.env');
for (const key of [
  'MODE', 'MARKET', 'SYMBOLS', 'SYMBOL', 'INTERVAL', 'STRATEGY', 'RISK_PCT',
  'MAX_OPEN_POSITIONS', 'LEVERAGE', 'MARGIN_TYPE', 'POLL_SECONDS',
  'BINANCE_API_KEY', 'BINANCE_API_SECRET', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID',
  'FOREX_PAPER_ENABLED', 'FOREX_PAPER_BALANCE', 'FOREX_INTERVAL', 'FOREX_SYMBOLS',
]) delete process.env[key];

const { loadConfig, STATE_DIR, DATA_DIR, ENV_FILE } = await import('../src/config.js');
const { checkDay } = await import('../src/risk.js');
const { cryptoJournalRows } = await import('../src/journal.js');
const {
  accountFingerprint, bindAccount, validateFuturesPositions, inspectFuturesProtection,
  inspectSpotProtection, validateApiRestrictions, inspectSymbolConfigs,
} = await import('../src/safety.js');
const { writeJsonAtomic } = await import('../src/persistence.js');
const { acquireLock, queueCommand, pendingCommands, processCommands, recoverCommands, commandDir } = await import('../src/control.js');
const { placeExits, modifyPosition, manualClose, managePosition, preflightAccount, recordClose } = await import('../src/bot.js');
const { FOREX_SYMBOLS, forexPnl, forexQty, normalizeYahooCandles } = await import('../src/forex.js');
const { forexDashboardData } = await import('../src/dashboard.js');

after(() => fs.rmSync(TEST_ROOT, { recursive: true, force: true }));

const rules = {
  BTCUSDT: { base: 'BTC', quote: 'USDT', stepSize: 0.001, minQty: 0.001, tickSize: 0.1, minNotional: 5 },
};
const baseCfg = {
  mode: 'testnet', market: 'futures', symbol: 'BTCUSDT', symbols: ['BTCUSDT'],
  leverage: 3, marginType: 'isolated', requireIpRestrict: true,
  feePct: 0.05, telegramToken: '', telegramChatId: '', telegramGroupId: '', groupShare: '',
};
const longPos = (overrides = {}) => ({
  side: 'long', qty: 0.01, entry: 100, sl: 95, tp: 115, riskAmt: 0.05,
  entryT: 1700000000000, reason: 'test', exitVersion: 0, ...overrides,
});

test('tests are isolated from production state, data and .env', () => {
  assert.equal(STATE_DIR, path.join(TEST_ROOT, 'state'));
  assert.equal(DATA_DIR, path.join(TEST_ROOT, 'data'));
  assert.equal(ENV_FILE, path.join(TEST_ROOT, '.env'));
});

test('configuration accepts defaults and rejects invalid safety limits', () => {
  const cfg = loadConfig({});
  assert.equal(cfg.mode, 'paper');
  assert.equal(cfg.marginType, 'isolated');
  assert.equal(cfg.requireIpRestrict, true);
  assert.equal(cfg.paperDataSource, 'live');
  assert.equal(loadConfig({ 'paper-data-source': 'testnet' }).paperDataSource, 'testnet');
  assert.throws(() => loadConfig({ mode: 'live', 'paper-data-source': 'testnet' }), /only valid with MODE=paper/);
  assert.throws(() => loadConfig({ 'paper-data-source': 'mirror' }), /PAPER_DATA_SOURCE/);
  assert.throws(() => loadConfig({ interval: '7m' }), /INTERVAL/);
  assert.throws(() => loadConfig({ strategy: 'not-a-strategy' }), /STRATEGY/);
  assert.throws(() => loadConfig({ risk: 3 }), /RISK_PCT/);
  assert.throws(() => loadConfig({ 'max-open': 0 }), /MAX_OPEN_POSITIONS/);
  assert.throws(() => loadConfig({ leverage: 2.5 }), /LEVERAGE/);
  assert.throws(() => loadConfig({ 'margin-type': 'portfolio' }), /MARGIN_TYPE/);
  assert.throws(() => loadConfig({ 'trend-exit': 'unknown' }), /TREND_EXIT/);
  assert.equal(cfg.forexPaperEnabled, false);
  assert.deepEqual(cfg.forexSymbols, ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'XAUUSD']);
  process.env.FOREX_PAPER_ENABLED = 'true';
  try {
    assert.equal(loadConfig({}).forexPaperEnabled, true);
    assert.throws(() => loadConfig({ mode: 'live' }), /FOREX_PAPER_ENABLED is only valid with MODE=paper/);
  } finally { delete process.env.FOREX_PAPER_ENABLED; }
  assert.throws(() => loadConfig({ 'forex-interval': '3m' }), /FOREX_INTERVAL/);
  assert.throws(() => loadConfig({ 'forex-symbols': 'EURUSD,US30' }), /FOREX_SYMBOLS/);
});

test('malformed numeric environment values fail fast', () => {
  const old = process.env.POLL_SECONDS;
  process.env.POLL_SECONDS = 'twenty';
  try { assert.throws(() => loadConfig({}), /POLL_SECONDS must be a finite number/); }
  finally {
    if (old === undefined) delete process.env.POLL_SECONDS;
    else process.env.POLL_SECONDS = old;
  }
});

test('daily risk gate enforces loss, trade count, and invalid-equity fail-closed behavior', () => {
  const cfg = { dailyLossPct: 2, maxTradesPerDay: 2 };
  const day = {};
  assert.equal(checkDay(day, cfg, 1000, Date.UTC(2026, 0, 1)).ok, true);
  day.trades = 2;
  assert.match(checkDay(day, cfg, 1000, Date.UTC(2026, 0, 1)).reason, /max 2/);
  day.trades = 0;
  assert.equal(checkDay(day, cfg, 975, Date.UTC(2026, 0, 1)).justHalted, true);
  assert.equal(checkDay(day, cfg, 975, Date.UTC(2026, 0, 1)).ok, false);
  assert.equal(checkDay({}, cfg, 0, Date.UTC(2026, 0, 2)).ok, false);
  assert.equal(checkDay({}, cfg, Number.NaN, Date.UTC(2026, 0, 2)).ok, false);
});

test('account fingerprint binds state to the configured API key', () => {
  const fp = accountFingerprint('api-key-one');
  assert.equal(fp.length, 24);
  assert.notEqual(fp, accountFingerprint('api-key-two'));
  const state = { positions: {} };
  assert.equal(bindAccount(state, 'api-key-one'), fp);
  assert.throws(() => bindAccount(state, 'api-key-two'), /different Binance API key/);
  assert.throws(() => bindAccount({ positions: { BTCUSDT: longPos() } }, 'api-key-one'), /no account fingerprint/);
  assert.throws(() => bindAccount({ positions: {}, pendingEntry: { clientOrderId: 'x' } }, 'api-key-one'), /no account fingerprint/);
});

test('Futures reconciliation rejects hedge mode, unmanaged, mismatched and locally-only positions', () => {
  const pos = longPos();
  assert.equal(validateFuturesPositions({
    symbols: ['BTCUSDT'], positions: { BTCUSDT: pos },
    exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '0.01' }], rules,
  }), true);
  assert.throws(() => validateFuturesPositions({
    symbols: ['BTCUSDT'], positions: {}, exchangePositions: [], dualSidePosition: true, rules,
  }), /Hedge Mode/);
  assert.throws(() => validateFuturesPositions({
    symbols: ['BTCUSDT'], positions: {}, exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '0.01' }], rules,
  }), /local state has none/);
  assert.throws(() => validateFuturesPositions({
    symbols: ['BTCUSDT'], positions: {}, exchangePositions: [{ symbol: 'ETHUSDT', positionAmt: '1' }], rules,
  }), /Unmanaged/);
  assert.throws(() => validateFuturesPositions({
    symbols: ['BTCUSDT'], positions: { BTCUSDT: pos }, exchangePositions: [], rules,
  }), /Binance reports no position/);
  assert.throws(() => validateFuturesPositions({
    symbols: ['BTCUSDT'], positions: { BTCUSDT: { ...pos, side: 'short', sl: 105, tp: 85 } },
    exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '0.01' }], rules,
  }), /side mismatch/);
  assert.throws(() => validateFuturesPositions({
    symbols: ['BTCUSDT'], positions: { BTCUSDT: { ...pos, qty: 0.02 } },
    exchangePositions: [{ symbol: 'BTCUSDT', positionAmt: '0.01' }], rules,
  }), /quantity mismatch/);
});

test('Futures protection inspection adopts matching exits and flags missing/manual/stale orders', () => {
  const pos = longPos();
  const sl = {
    algoId: 1, clientAlgoId: 'zbx-BTCUSDT-test-sl-0', symbol: 'BTCUSDT', type: 'STOP_MARKET',
    side: 'SELL', triggerPrice: '95', closePosition: true, algoStatus: 'NEW',
  };
  const manual = {
    orderId: 2, clientOrderId: 'manual-limit', symbol: 'BTCUSDT', type: 'LIMIT',
    side: 'BUY', stopPrice: '0', origQty: '0.01', status: 'NEW',
  };
  const inspection = inspectFuturesProtection({
    symbol: 'BTCUSDT', position: pos, openOrders: [manual], openAlgoOrders: [sl], rules: rules.BTCUSDT,
  });
  assert.equal(inspection.refs.sl.id, 1);
  assert.deepEqual(inspection.missing, ['tp']);
  assert.equal(inspection.unknown.length, 1);

  const flat = inspectFuturesProtection({
    symbol: 'BTCUSDT', position: null, openOrders: [manual], openAlgoOrders: [sl], rules: rules.BTCUSDT,
  });
  assert.equal(flat.staleBot.length, 1);
  assert.equal(flat.unknown.length, 1);
});

test('Spot protection inspection flags missing stop, manual orders and stale bot orders', () => {
  const pos = longPos({ stopOrderId: 10 });
  const stop = {
    orderId: 10, clientOrderId: 'zbx-BTCUSDT-test-sl-0', symbol: 'BTCUSDT',
    type: 'STOP_LOSS_LIMIT', side: 'SELL', stopPrice: '95', origQty: '0.01', status: 'NEW',
  };
  const ok = inspectSpotProtection({
    symbol: 'BTCUSDT', position: pos, balance: { free: 0, locked: 0.01 },
    openOrders: [stop], rules: rules.BTCUSDT,
  });
  assert.equal(ok.stopOrder.orderId, 10);
  assert.equal(ok.missingStop, false);

  const missing = inspectSpotProtection({
    symbol: 'BTCUSDT', position: pos, balance: { free: 0.01, locked: 0 },
    openOrders: [], rules: rules.BTCUSDT,
  });
  assert.equal(missing.missingStop, true);
});

test('API restrictions refuse fund-moving permissions and missing IP restriction', () => {
  const safe = {
    enableReading: true, enableFutures: true, enableWithdrawals: false,
    enableInternalTransfer: false, permitsUniversalTransfer: false, ipRestrict: true,
  };
  assert.deepEqual(validateApiRestrictions(safe, { market: 'futures' }).warnings, []);
  assert.throws(() => validateApiRestrictions({ ...safe, enableWithdrawals: true }, { market: 'futures' }), /withdrawals are ON/);
  assert.throws(() => validateApiRestrictions({ ...safe, enableInternalTransfer: true }, { market: 'futures' }), /internal transfers/);
  assert.throws(() => validateApiRestrictions({ ...safe, ipRestrict: false }, { market: 'futures' }), /no IP restriction/);
  assert.throws(() => validateApiRestrictions({ ...safe, enableFutures: false }, { market: 'futures' }), /Futures trading permission is OFF/);
  assert.match(validateApiRestrictions({ ...safe, enableSpotAndMarginTrading: true }, { market: 'futures' }).warnings[0], /dedicated key/);
});

test('symbol config inspection only auto-configures flat symbols', () => {
  const configs = [{ symbol: 'BTCUSDT', marginType: 'CROSSED', leverage: 10 }];
  const flat = inspectSymbolConfigs({
    symbols: ['BTCUSDT'], configs, marginType: 'isolated', leverage: 3,
    positions: {}, openOrderSymbols: new Set(),
  });
  assert.equal(flat.actions.length, 1);
  assert.equal(flat.actions[0].setMargin, true);
  assert.equal(flat.actions[0].setLeverage, true);

  const busy = inspectSymbolConfigs({
    symbols: ['BTCUSDT'], configs, marginType: 'isolated', leverage: 3,
    positions: { BTCUSDT: longPos() }, openOrderSymbols: new Set(),
  });
  assert.equal(busy.actions.length, 0);
  assert.match(busy.errors[0], /will not change margin\/leverage/);
});

test('atomic JSON persistence writes valid state with restrictive POSIX permissions', () => {
  const dir = fs.mkdtempSync(path.join(TEST_ROOT, 'atomic-'));
  const file = path.join(dir, 'portfolio.json');
  writeJsonAtomic(file, { positions: {}, risk: 'ok' });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { positions: {}, risk: 'ok' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['portfolio.json']);
});

test('PID lock is exclusive, stale locks can be replaced, and tests use temp state', () => {
  const stateDir = path.join(TEST_ROOT, 'lock-state');
  fs.mkdirSync(stateDir, { recursive: true });
  const lockFile = path.join(stateDir, 'bot.pid');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 2147483647, started: 1 }));
  const release = acquireLock({ mode: 'test', market: 'futures' }, { stateDir });
  try {
    assert.throws(() => acquireLock({ mode: 'test', market: 'futures' }, { stateDir }), /Another bot is already running/);
  } finally { release(); }
  fs.writeFileSync(lockFile, '');
  assert.throws(() => acquireLock({ mode: 'test', market: 'futures' }, { stateDir }), /just created/);
  fs.rmSync(lockFile, { force: true });
});

test('commands are acked only after success and transient failures retry', async () => {
  const cmdDir = path.join(TEST_ROOT, 'commands-retry');
  const id = queueCommand({ type: 'close', symbol: 'BTCUSDT' }, { cmdDir, now: 1000 });
  let calls = 0;
  const first = await processCommands(async () => {
    calls++;
    throw new Error('temporary network failure');
  }, { cmdDir, now: 1000 });
  assert.equal(first[0].status, 'retry');
  assert.equal(pendingCommands({ cmdDir })[0].id, id);
  assert.equal(pendingCommands({ cmdDir })[0].attempts, 1);

  const second = await processCommands(async () => { calls++; }, { cmdDir, now: 7000 });
  assert.equal(second[0].status, 'completed');
  assert.equal(calls, 2);
  assert.equal(pendingCommands({ cmdDir, includeProcessing: true }).length, 0);
});

test('permanent command failures are kept as failed files; processing commands recover', async () => {
  const cmdDir = path.join(TEST_ROOT, 'commands-failed');
  queueCommand({ type: 'open', symbol: 'BTCUSDT', side: 'long' }, { cmdDir, now: 2000 });
  const result = await processCommands(async () => {
    const e = new Error('invalid request');
    e.permanent = true;
    throw e;
  }, { cmdDir, now: 2000 });
  assert.equal(result[0].status, 'failed');
  assert.equal(fs.readdirSync(cmdDir).some((f) => f.endsWith('.failed.json')), true);

  const recoverDir = path.join(TEST_ROOT, 'commands-recover');
  const id = queueCommand({ type: 'close', symbol: 'BTCUSDT' }, { cmdDir: recoverDir, now: Date.now() });
  fs.renameSync(path.join(recoverDir, `${id}.json`), path.join(recoverDir, `${id}.processing.json`));
  const recovered = recoverCommands({ cmdDir: recoverDir, now: Date.now() });
  assert.equal(recovered.recovered.length, 1);
  assert.equal(pendingCommands({ cmdDir: recoverDir })[0].attempts, 1);
});

test('placeExits rolls back the first exit when the second fails', async () => {
  const cancelled = [];
  let calls = 0;
  const ex = {
    async futuresExit(symbol, side, type, triggerPrice, { clientAlgoId }) {
      calls++;
      if (calls === 2) throw new Error('TP rejected');
      return { algoId: 11, clientAlgoId, symbol, side, type, triggerPrice, algoStatus: 'NEW' };
    },
    async cancelAlgoOrder(ref) { cancelled.push(ref); },
  };
  await assert.rejects(placeExits(baseCfg, ex, rules.BTCUSDT, longPos()), /TP rejected/);
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0].algoId, 11);
});

test('Futures modify places new exits before cancelling old and does not mutate state on failure', async () => {
  const sequence = [];
  const state = { positions: { BTCUSDT: longPos({ exits: { sl: { kind: 'algo', id: 1, clientId: 'old-sl' } } }) } };
  const ex = {
    async price() { return 100; },
    async futuresExit(symbol, side, type, triggerPrice, { clientAlgoId }) {
      sequence.push(`place:${type}`);
      return { algoId: sequence.length + 10, clientAlgoId, symbol, side, type, triggerPrice, algoStatus: 'NEW' };
    },
    async cancelAlgoOrder() { sequence.push('cancel-old'); },
  };
  await modifyPosition(baseCfg, ex, rules, state, () => {}, { id: 'cmd1', symbol: 'BTCUSDT', sl: 94 });
  assert.deepEqual(sequence, ['place:STOP_MARKET', 'place:TAKE_PROFIT_MARKET', 'cancel-old']);
  assert.equal(state.positions.BTCUSDT.sl, 94);
  assert.equal(state.positions.BTCUSDT.lastModifyCommandId, 'cmd1');

  const before = structuredClone(state.positions.BTCUSDT);
  const failing = {
    async price() { return 100; },
    async futuresExit() { throw new Error('replacement rejected'); },
    async cancelAlgoOrder() { throw new Error('old exit must not be cancelled'); },
  };
  await assert.rejects(
    modifyPosition(baseCfg, failing, rules, state, () => {}, { id: 'cmd2', symbol: 'BTCUSDT', sl: 93 }),
    /replacement rejected/,
  );
  assert.deepEqual(state.positions.BTCUSDT, before);
});

test('Futures manual close restores protection when market close fails', async () => {
  const pos = longPos({ exits: { sl: { kind: 'algo', id: 1, clientId: 'old-sl' } } });
  const state = { positions: { BTCUSDT: pos } };
  let restored = 0;
  const ex = {
    async price() { return 100; },
    async cancelAlgoOrder() {},
    async positionAmt() { return 0.01; },
    async marketOrder() { throw new Error('close rejected'); },
    async futuresExit(symbol, side, type, triggerPrice, { clientAlgoId }) {
      restored++;
      return { algoId: 20 + restored, clientAlgoId, symbol, side, type, triggerPrice, algoStatus: 'NEW' };
    },
  };
  await assert.rejects(manualClose(baseCfg, ex, rules.BTCUSDT, state, () => {}), /close rejected/);
  assert.equal(restored, 2);
  assert.equal(state.positions.BTCUSDT.exits.sl.id, 21);
});

test('managePosition repairs missing Futures protection', async () => {
  const state = { positions: { BTCUSDT: longPos() } };
  let placed = 0;
  const ex = {
    async positionAmt() { return 0.01; },
    async futuresOpenOrders() { return []; },
    async futuresOpenAlgoOrders() { return []; },
    async futuresExit(symbol, side, type, triggerPrice, { clientAlgoId }) {
      placed++;
      return { algoId: 30 + placed, clientAlgoId, symbol, side, type, triggerPrice, algoStatus: 'NEW' };
    },
  };
  await managePosition(baseCfg, ex, rules.BTCUSDT, state, () => {}, 100);
  assert.equal(placed, 2);
  assert.equal(state.positions.BTCUSDT.exits.sl.id, 31);
  assert.equal(state.positions.BTCUSDT.exits.tp.id, 32);
});

test('Spot partial stop fill updates remaining quantity instead of selling the full position', async () => {
  const cfg = { ...baseCfg, market: 'spot' };
  const pos = longPos({
    qty: 1,
    stopOrderId: 10,
    exits: { sl: { kind: 'order', id: 10, clientId: 'zbx-test-sl' } },
  });
  const state = { positions: { BTCUSDT: pos } };
  const stop = {
    orderId: 10, clientOrderId: 'zbx-test-sl', symbol: 'BTCUSDT', type: 'STOP_LOSS_LIMIT',
    side: 'SELL', stopPrice: '95', origQty: '1', executedQty: '0.4',
    cummulativeQuoteQty: '38', status: 'PARTIALLY_FILLED',
  };
  const ex = {
    async spotAccount() { return { balances: [{ asset: 'BTC', free: 0, locked: 0.6 }] }; },
    async spotOpenOrders() { return [stop]; },
  };
  await managePosition(cfg, ex, rules.BTCUSDT, state, () => {}, 96);
  assert.equal(state.positions.BTCUSDT.qty, 0.6);
  assert.equal(state.positions.BTCUSDT.originalQty, 1);
  assert.deepEqual(state.positions.BTCUSDT.partialExit, { qty: 0.4, quote: 38 });
});

test('preflight configures margin/leverage only when flat and refuses existing Spot balance', async () => {
  let marginSet = null;
  let leverageSet = null;
  let configs = [{ symbol: 'BTCUSDT', marginType: 'CROSSED', leverage: 10 }];
  const futuresEx = {
    async apiRestrictions() { return null; },
    async accountInfo() { return {}; },
    async futuresMultiAssetsMargin() { return { multiAssetsMargin: false }; },
    async futuresPositionMode() { return { dualSidePosition: false }; },
    async futuresPositions() { return []; },
    async futuresSymbolConfig() { return configs; },
    async futuresOpenOrders() { return []; },
    async futuresOpenAlgoOrders() { return []; },
    async setMarginType(symbol, marginType) { marginSet = marginType; configs = [{ symbol, marginType, leverage: 10 }]; },
    async setLeverage(symbol, leverage) { leverageSet = leverage; configs = [{ symbol, marginType: 'ISOLATED', leverage }]; },
  };
  const summary = await preflightAccount(baseCfg, futuresEx, rules, { positions: {} }, () => {});
  assert.equal(marginSet, 'isolated');
  assert.equal(leverageSet, 3);
  assert.equal(summary.actions.length, 1);

  const spotCfg = { ...baseCfg, market: 'spot', allowExistingSpotBalance: false };
  const spotEx = {
    async apiRestrictions() { return null; },
    async spotAccount() {
      return { balances: [{ asset: 'USDT', free: 1000, locked: 0 }, { asset: 'BTC', free: 0.5, locked: 0 }] };
    },
    async price() { return 100; },
    async spotOpenOrders() { return []; },
  };
  await assert.rejects(
    preflightAccount(spotCfg, spotEx, rules, { positions: {} }, () => {}),
    /already holds/,
  );
});

test('recordClose journaling is idempotent across crash recovery', async () => {
  const cfg = { ...baseCfg, mode: 'paper' };
  const pos = longPos();
  const state = { positions: { BTCUSDT: pos }, paperEquity: 1000 };
  await recordClose(cfg, state, () => {}, { exit: 110, why: 'TP' });
  assert.equal(state.positions.BTCUSDT, undefined);
  const journalFile = path.join(STATE_DIR, 'journal.csv');
  const first = fs.readFileSync(journalFile, 'utf8');
  assert.equal(first.match(/zbclose:/g).length, 1);

  // Simulate crash after journal append but before position deletion.
  state.positions.BTCUSDT = pos;
  await recordClose(cfg, state, () => {}, pos.closing);
  const second = fs.readFileSync(journalFile, 'utf8');
  assert.equal(second.match(/zbclose:/g).length, 1);
});


test('Futures journal uses the matched full protective fill instead of the latest quote', async () => {
  const pos = longPos({ exits: { sl: { kind: 'algo', id: 30 }, tp: { kind: 'algo', id: 31 } } });
  const state = { positions: { BTCUSDT: pos } };
  const closedT = pos.entryT + 60_000;
  const ex = {
    async positionAmt() { return 0; },
    async futuresOpenOrders() { return []; },
    async futuresOpenAlgoOrders() { return []; },
    async cancelAlgoOrder() {},
    async futuresAlgoOrder({ algoId }) {
      return { symbol: 'BTCUSDT', actualOrderId: algoId === 30 ? '501' : '' };
    },
    async futuresOrder(symbol, { orderId }) {
      assert.equal(symbol, 'BTCUSDT');
      assert.equal(orderId, '501');
      return { symbol, side: 'SELL', status: 'FILLED', avgPrice: '94.50', executedQty: '0.010', updateTime: closedT };
    },
  };
  await managePosition({ ...baseCfg, strategy: 'combo' }, ex, rules.BTCUSDT, state, () => {}, 97);
  assert.equal(state.positions.BTCUSDT, undefined);
  assert.equal(pos.closing.exit, 94.5);
  assert.equal(pos.closing.why, 'SL');
  assert.equal(pos.closing.closedT, closedT);
  assert.equal(pos.closing.exitEstimated, false);
  const lastRow = cryptoJournalRows(fs.readFileSync(path.join(STATE_DIR, 'journal.csv'), 'utf8')).at(-1);
  assert.equal(lastRow.exit_vwap, '94.5');
  assert.match(lastRow.notes, /P&L uses estimated fees · Funding not included/);
  assert.doesNotMatch(lastRow.notes, /Exit price estimated/);
});

test('Futures journal labels the quote as estimated if the tracked fill is only partial', async () => {
  const pos = longPos({ exits: { sl: { kind: 'order', id: 30 } } });
  const state = { positions: { BTCUSDT: pos } };
  const ex = {
    async positionAmt() { return 0; },
    async futuresOpenOrders() { return []; },
    async futuresOpenAlgoOrders() { return []; },
    async cancelOrder() {},
    async futuresOrder(symbol) {
      return { symbol, side: 'SELL', status: 'FILLED', avgPrice: '94.50', executedQty: '0.005' };
    },
  };
  await managePosition({ ...baseCfg, strategy: 'combo' }, ex, rules.BTCUSDT, state, () => {}, 97);
  assert.equal(pos.closing.exit, 97);
  assert.equal(pos.closing.why, 'closed on exchange');
  assert.equal(pos.closing.exitEstimated, true);
  const lastRow = cryptoJournalRows(fs.readFileSync(path.join(STATE_DIR, 'journal.csv'), 'utf8')).at(-1);
  assert.match(lastRow.notes, /Exit price estimated/);
});

test('paper close signal uses net P&L when a favorable move does not cover fees', async (t) => {
  let message;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    message = JSON.parse(options.body).text;
    return Response.json({ ok: true });
  });
  const cfg = { ...baseCfg, mode: 'paper', telegramToken: 'mock-token', telegramGroupId: 'mock-group', groupShare: 'trades' };
  const state = { positions: { BTCUSDT: longPos() }, paperEquity: 1000 };
  const closed = await recordClose(cfg, state, () => {}, { exit: 100.05, why: 'manual' });
  assert.ok(closed.pnl < 0);
  assert.match(message, /အရှုံးနဲ့ ပိတ်ပြီ/);
  assert.match(message, /ဈေးရွေ့လျားမှု \+0\.05% · P&L -0\.05%/);
});

test('Forex paper helpers normalize Yahoo bars and size/convert PnL in USD', () => {
  const result = {
    timestamp: [300, 360, 600, 900],
    indicators: { quote: [{ open: [1, 1.1, 1.2, 1.3], high: [1.2, 1.2, 1.3, 1.4], low: [0.9, 1.0, 1.1, 1.2], close: [1.1, 1.15, 1.25, 1.35], volume: [1, 2, 3, 4] }] },
  };
  const candles = normalizeYahooCandles(result, '5m', 900_000);
  assert.deepEqual(candles.map((c) => c.t), [300_000, 600_000]);
  assert.equal(candles[0].c, 1.15); // irregular same-bucket bar replaces the earlier one
  const eur = FOREX_SYMBOLS.find((d) => d.symbol === 'EURUSD');
  const jpy = FOREX_SYMBOLS.find((d) => d.symbol === 'USDJPY');
  assert.ok(Math.abs(forexPnl(eur, { side: 'long', entry: 1.10, qty: 10000 }, 1.11) - 100) < 1e-9);
  assert.ok(Math.abs(forexPnl(jpy, { side: 'long', entry: 160, qty: 16000 }, 161) - (16000 / 161)) < 1e-9);
  const sized = forexQty(eur, 1000, 0.5, 1.10, 0.005);
  // 1x leverage ceiling caps notional at 950 USD, so modeled risk < 5 USD.
  assert.ok(Math.abs(sized.qty * 1.10 - 950) < 1e-6);
  assert.ok(sized.riskAmt < 5 && sized.riskAmt > 4);
});


test('dashboard Forex data parses paper state/journal without network when disabled', async () => {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(path.join(STATE_DIR, 'forex-paper-portfolio.json'), JSON.stringify({
    positions: { EURUSD: { side: 'long', entry: 1.1, qty: 1000, sl: 1.09, tp: 1.12 } },
    day: { key: '2026-12-21', startEquity: 1000, trades: 1, halted: false },
    paperEquity: 1005, heartbeat: 123,
  }));
  fs.writeFileSync(path.join(STATE_DIR, 'forex-journal.csv'),
    'closed_at,symbol,side,entry,exit,qty,pnl_usd,why,reason\n' +
    '2026-12-21T00:00:00.000Z,EURUSD,long,1.1,1.105,1000,5.0000,TP,"test"\n');
  const data = await forexDashboardData({
    forexPaperEnabled: false, forexInterval: '5m', forexPaperBalance: 1000,
    forexSymbols: ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'XAUUSD'],
  });
  assert.equal(data.enabled, false);
  assert.equal(data.positions.length, 1);
  assert.equal(data.positions[0].current, null);
  assert.equal(data.journal.totalClosed, 1);
  assert.equal(data.journal.totalPnl, 5);
  assert.equal(data.journal.winRatePct, 100);
});
