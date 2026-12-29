// Skill v1.1 + Bot 4H Breakout tests. Isolated temp dirs via env overrides
// set by the parent test file are not needed here: pure functions only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ZBOT_STATE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'zbot-skill-state-'));
process.env.ZBOT_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'zbot-skill-data-'));
process.env.ZBOT_ENV_FILE ??= path.join(process.env.ZBOT_STATE_DIR, '.env');

const { candidateRiskBudget, checkDay, sizeForRisk, totalOpenRisk, maxNotional, utcDayKey } = await import('../src/risk.js');
const { loadConfig } = await import('../src/config.js');
const { prepare, signalAt, channelExitAt } = await import('../src/strategies.js');
const { backtestPortfolio, holdoutSummary, fundingCost } = await import('../src/backtest.js');
const { signalSummaryMm } = await import('../src/plain.js');
const { JOURNAL_FIELDS, cryptoJournalRows, forexJournalRows, journalCsv, journalJson, exportJournal } = await import('../src/journal.js');
const { forexQty, FOREX_SYMBOLS } = await import('../src/forex.js');

const candle = (t, o, h, l, c) => ({ t, o, h, l, c, v: 1, closeT: t + 4 * 3600e3 - 1 });

test('config caps: risk max 1, daily max 2, leverage default 1, breakout4h paper/4h only', () => {
  assert.throws(() => loadConfig({ risk: 1.01 }), /RISK_PCT/);
  const cfg = loadConfig({});
  assert.equal(cfg.riskPct, 0.5);
  assert.equal(cfg.dailyLossPct, 2);
  assert.equal(cfg.leverage, 1);
  process.env.DAILY_LOSS_PCT = '3';
  assert.throws(() => loadConfig({}), /DAILY_LOSS_PCT/);
  delete process.env.DAILY_LOSS_PCT;
  assert.throws(() => loadConfig({ strategy: 'breakout4h', interval: '5m' }), /INTERVAL=4h/);
  assert.equal(loadConfig({ strategy: 'breakout4h', interval: '4h' }).strategy, 'breakout4h');
  assert.throws(() => loadConfig({ strategy: 'breakout1h', interval: '4h' }), /INTERVAL=1h/);
  const c1 = loadConfig({ strategy: 'breakout1h', interval: '1h' });
  assert.equal(c1.analysisInterval, '4h');
  assert.throws(() => loadConfig({ strategy: 'breakout1h', interval: '1h', mode: 'live' }), /paper-only/);
});

test('total open risk + daily projected budget is the smallest room', () => {
  // equity 1000: setup 0.5% = 5; open risk 18 -> total room 2; daily room 20-0-18=2
  assert.equal(candidateRiskBudget({ equity: 1000, riskPct: 0.5, openRisk: 18, day: { startEquity: 1000 }, dailyLossPct: 2 }), 2);
  assert.equal(candidateRiskBudget({ equity: 1000, riskPct: 0.5, openRisk: 25, day: { startEquity: 1000 } }), 0);
  assert.equal(candidateRiskBudget({ equity: 1000, riskPct: 5, openRisk: 0, day: { startEquity: 1000 } }), 10); // setup capped 1%
  assert.ok(Number.isNaN(totalOpenRisk([{ entry: 100, qty: 1 }]))); // unverifiable -> fail closed
  const day = { key: utcDayKey(Date.UTC(2026, 0, 1, 23)), startEquity: 1000, trades: 0, halted: false };
  // realized -1% + projected 1.5% >= 2% blocks but does not latch halt
  const gate = checkDay(day, { dailyLossPct: 2, maxTradesPerDay: 5 }, 990, Date.UTC(2026, 0, 1, 23), 15);
  assert.equal(gate.ok, false); assert.equal(day.halted, false);
  // UTC boundary resets even though Myanmar date differs
  assert.equal(checkDay(day, { dailyLossPct: 2, maxTradesPerDay: 5 }, 990, Date.UTC(2026, 0, 2, 0, 30), 0).ok, true);
});

test('sizing includes fees/slippage and leverage cap rounds down', () => {
  const qty = sizeForRisk({ riskAmt: 5, entry: 100, stop: 95, feePct: 0.05, slippagePct: 0.02, maxNotional: 950, qtyStep: 0.001 });
  assert.ok(qty * (5 + 100 * 0.0012) <= 5 + 1e-9);
  assert.equal(maxNotional({ market: 'futures', leverage: 1 }, 1000), 950);
  assert.equal(maxNotional({ market: 'spot', leverage: 5 }, 1000), 950);
  const eur = FOREX_SYMBOLS[0];
  const fx = forexQty(eur, 1000, 0.5, 1.1, 0.005, { leverage: 1 });
  assert.ok(fx.qty * 1.1 <= 950 + 1e-9);
});

function breakoutSeries() {
  // 30 flat bars (h=101,l=99), then breakout close 102, then drift, then
  // close below prior-10 low, then next-open exit bar.
  const ks = [];
  for (let i = 0; i < 30; i++) ks.push(candle(i * 14400e3, 100, 101, 99, 100));
  ks.push(candle(30 * 14400e3, 100, 103, 100, 102)); // signal: close > prior20 high 101
  ks.push(candle(31 * 14400e3, 102, 104, 101, 103)); // entry at open 102
  for (let i = 32; i < 42; i++) ks.push(candle(i * 14400e3, 103, 104, 102, 103));
  ks.push(candle(42 * 14400e3, 103, 103, 100, 101)); // close 101 < prior10 low 102 -> exit next open
  ks.push(candle(43 * 14400e3, 101, 102, 100, 101));
  ks.push(candle(44 * 14400e3, 101, 102, 100, 101));
  return ks;
}

test('breakout4h: Donchian20 excludes signal candle, ATR stop, 10-candle exit trigger', () => {
  const ks = breakoutSeries();
  const x = prepare(ks);
  const sig = signalAt('breakout4h', x, 30, { allowShort: true, feePct: 0.05 });
  assert.equal(sig.side, 'long');
  assert.equal(sig.stopDist, 2 * x.atr[30]);
  assert.equal(sig.exitChannel, 10);
  assert.equal(sig.exitTrigger, 99); // prior-10 lowest low, signal candle low=100 excluded from range calc (min of prior 10 = 99)
  // No signal when close equals prior high (must cross, not touch)
  const flat = ks.slice(0, 30).concat([candle(30 * 14400e3, 100, 101, 99, 101)]);
  assert.equal(signalAt('breakout4h', prepare(flat), 30, { allowShort: true, feePct: 0.05 }), null);
  // Exit check excludes checked candle: bar42 low=100 is below trigger but
  // trigger is prior-10 low (102); close 101 < 102 crosses.
  assert.deepEqual(channelExitAt(x, 42, 'long'), { trigger: 102, why: 'EXIT10' });
  assert.equal(channelExitAt(x, 41, 'long'), null);
});

test('breakout1h: volume>=1.5x and 4H analysis bias must align', () => {
  const ks = [];
  for (let i = 0; i < 230; i++) ks.push(candle(i * 3600e3, 100, 101, 99, 100));
  ks.push(candle(230 * 3600e3, 100, 103, 100, 102));
  const x = prepare(ks);
  x.v = x.v.map(() => 100);
  assert.equal(signalAt('breakout1h', x, 230, { allowShort: true, feePct: 0.05, analysisBias: 'long' }), null);
  x.v[230] = 200;
  assert.equal(signalAt('breakout1h', x, 230, { allowShort: true, feePct: 0.05, analysisBias: 'short' }), null);
  const sig = signalAt('breakout1h', x, 230, { allowShort: true, feePct: 0.05, analysisBias: 'long' });
  assert.equal(sig.side, 'long');
  assert.match(sig.reason, /1H close above prior-20 high.*volume>=1.5x.*4H analysis bias long/);
  assert.equal(sig.stopDist, 3 * x.atr[230]);
  assert.equal(sig.tpDist, 2 * sig.stopDist);
});

test('reverse signals: future Long flips to Short, exit trigger flips, paper-only config', () => {
  const ks = breakoutSeries();
  const x = prepare(ks);
  const sig = signalAt('breakout4h', x, 30, { allowShort: true, feePct: 0.05, reverseSignals: true });
  assert.equal(sig.side, 'short');
  assert.equal(sig.stopDist, 2 * x.atr[30]); // same SL distance, mirrored by caller
  assert.equal(sig.exitChannel, 10);
  assert.equal(sig.exitTrigger, 101); // prior-10 highest high, signal candle excluded
  assert.match(sig.reason, /REVERSE test: original LONG signal flipped to SHORT/);
  // Spot cannot take the flipped short.
  assert.equal(signalAt('breakout4h', x, 30, { allowShort: false, feePct: 0.05, reverseSignals: true }), null);
  // Config: reverse is paper-only.
  process.env.REVERSE_SIGNALS = 'true';
  try {
    assert.equal(loadConfig({}).reverseSignals, true);
    assert.throws(() => loadConfig({ mode: 'live' }), /REVERSE_SIGNALS is paper-only/);
  } finally { delete process.env.REVERSE_SIGNALS; }
  assert.equal(loadConfig({}).reverseSignals, false);
});

test('backtest breakout4h: next-open entry/exit, costs, holdout, funding', () => {
  const ks = breakoutSeries();
  const cfg = {
    strategy: 'breakout4h', market: 'futures', symbol: 'BTCUSDT', symbols: ['BTCUSDT'],
    startBalance: 1000, riskPct: 0.5, dailyLossPct: 2, maxOpen: 4, maxTradesPerDay: 5,
    leverage: 1, feePct: 0.05, slippagePct: 0.02, spreadPct: 0.01, allowShort: true,
    minRR: 1.5, minRRMeanrev: 1,
  };
  const res = backtestPortfolio({ BTCUSDT: ks }, cfg);
  assert.equal(res.trades.length, 1);
  const t = res.trades[0];
  assert.equal(t.entryT, ks[31].t); // next candle open after signal
  assert.ok(t.entry > 102); // slippage+spread adverse
  assert.equal(t.exitT, ks[43].t); // next open after exit-signal close
  assert.match(t.why, /EXIT10/);
  assert.ok(t.riskAmt <= 5 + 1e-9);
  const hold = holdoutSummary(res.trades, 1000, ks.at(-1).t);
  assert.equal(hold.trades, 1);
  const funding = fundingCost({ fundingEvents: { BTCUSDT: [{ t: t.entryT + 1, rate: 0.0001 }] } }, 'BTCUSDT', t, t.exitT);
  assert.ok(funding > 0);
});

test('backtest stop priority over channel exit', () => {
  const ks = breakoutSeries();
  ks[32] = candle(32 * 14400e3, 103, 104, 90, 95); // SL hit intrabar + close below trigger
  const cfg = {
    strategy: 'breakout4h', market: 'futures', symbol: 'BTCUSDT', symbols: ['BTCUSDT'],
    startBalance: 1000, riskPct: 0.5, dailyLossPct: 2, maxOpen: 4, maxTradesPerDay: 5,
    leverage: 1, feePct: 0.05, slippagePct: 0.02, spreadPct: 0.01, allowShort: true, minRR: 1.5, minRRMeanrev: 1,
  };
  const res = backtestPortfolio({ BTCUSDT: ks }, cfg);
  assert.equal(res.trades[0].why, 'SL');
  assert.equal(res.trades[0].exitT, ks[32].t);
});

test('signal summary shows Entry/SL/10-candle exit trigger separately, MMT, disclaimer', () => {
  const text = signalSummaryMm({
    status: 'WATCH', symbol: 'BTCUSDT', side: 'long', entry: 102, sl: 98,
    exitTrigger: 99, reason: '4H close above prior-20 high', blocker: 'risk budget',
    funding: 'UNVERIFIED',
  });
  assert.match(text, /Entry: 102/);
  assert.match(text, /Stop Loss \/ invalidation: 98/);
  assert.match(text, /10-candle exit trigger \(fixed TP မဟုတ်\): 99/);
  assert.doesNotMatch(text, /TP1:/);
  assert.match(text, /MMT/);
  assert.match(text, /assessment/);
});

test('journal export fields, CSV CRLF + formula escaping, JSON nulls', () => {
  const crypto = cryptoJournalRows(
    'opened,closed,mode,market,symbol,strategy,side,entry,exit,qty,sl,tp,pnl_usdt,R,exit_reason,entry_reason\n'
    + '2026-01-01T00:00:00Z,2026-01-02T00:00:00Z,paper,futures,BTCUSDT,breakout4h,long,100,110,0.1,95,999,1,0.2,EXIT10,"=cmd [zbclose:abc123]"\n');
  assert.deepEqual(Object.keys(crypto[0]), JOURNAL_FIELDS);
  assert.equal(crypto[0].trade_id, 'zb-abc123');
  assert.equal(crypto[0].gross_realized_pnl_account_ccy, null);
  assert.equal(crypto[0].net_realized_pnl_account_ccy, '1');
  const fx = forexJournalRows('closed_at,symbol,side,entry,exit,qty,pnl_usd,why,reason\n2026-01-02T00:00:00Z,EURUSD,long,1.1,1.11,1000,10,TP,"@evil"\n');
  const evil = { ...crypto[0], trade_id: 'zb-evil', notes: '=cmd' };
  const csv = journalCsv([evil, ...fx]);
  assert.ok(csv.includes('\r\n'));
  assert.ok(csv.includes("'=cmd"));
  assert.ok(csv.includes('swap UNVERIFIED'));
  const json = JSON.parse(journalJson(crypto));
  assert.equal(json.schema_version, '1.0');
  assert.equal(json.trades[0].carry_account_ccy, null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbot-journal-'));
  fs.writeFileSync(path.join(dir, 'journal.csv'),
    'opened,closed,mode,market,symbol,strategy,side,entry,exit,qty,sl,tp,pnl_usdt,R,exit_reason,entry_reason\n'
    + '2026-01-01T00:00:00Z,2026-01-02T00:00:00Z,paper,futures,BTCUSDT,combo,long,100,110,0.1,95,120,1,0.2,TP,reason\n');
  const out = exportJournal({ stateDir: dir, outDir: dir, format: 'csv', date: new Date('2026-01-03T00:00:00Z') });
  assert.match(path.basename(out.file), /^zbot-journal-2026-01-03\.csv$/);
  assert.equal(out.rows, 1);
});
