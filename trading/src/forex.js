import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.js';
import { prepare, signalAt, channelExitAt, channelTrigger } from './strategies.js';
import { writeJsonAtomic } from './persistence.js';
import { log, alert } from './notify.js';
import { checkDay, candidateRiskBudget, totalOpenRisk, modeledLossPerUnit, leverageCeiling } from './risk.js';
import { signalSummaryMm, closeMm, fmtNum } from './plain.js';

const INTERVAL_SECONDS = { '5m': 300, '15m': 900, '1h': 3600 };

export const FOREX_SYMBOLS = [
  { symbol: 'EURUSD', yahoo: 'EURUSD=X', label: 'EUR/USD', spread: 0.00012, digits: 5 },
  { symbol: 'GBPUSD', yahoo: 'GBPUSD=X', label: 'GBP/USD', spread: 0.00015, digits: 5 },
  { symbol: 'USDJPY', yahoo: 'USDJPY=X', label: 'USD/JPY', spread: 0.015, digits: 3 },
  { symbol: 'AUDUSD', yahoo: 'AUDUSD=X', label: 'AUD/USD', spread: 0.00015, digits: 5 },
  { symbol: 'XAUUSD', yahoo: 'GC=F', label: 'Gold (GC proxy)', spread: 0.35, digits: 2 },
];

const stateFile = path.join(STATE_DIR, 'forex-paper-portfolio.json');
const journalFile = path.join(STATE_DIR, 'forex-journal.csv');


function loadState(startEquity) {
  const state = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    : { positions: {}, lastBarT: {}, day: {}, paperEquity: startEquity };
  state.positions ??= {};
  state.lastBarT ??= {};
  state.day ??= {};
  if (!Number.isFinite(Number(state.paperEquity))) state.paperEquity = startEquity;
  return state;
}

export function normalizeYahooCandles(result, interval = '5m', nowMs = Date.now()) {
  const seconds = INTERVAL_SECONDS[interval] ?? 300;
  const quote = result?.indicators?.quote?.[0] ?? {};
  const nowSec = Math.floor(nowMs / 1000);
  const candles = [];
  for (let i = 0; i < (result?.timestamp?.length ?? 0); i++) {
    const t = Math.floor(result.timestamp[i] / seconds) * seconds * 1000;
    const candle = { t, o: quote.open?.[i], h: quote.high?.[i], l: quote.low?.[i], c: quote.close?.[i], v: quote.volume?.[i] ?? 0 };
    if (result.timestamp[i] + seconds <= nowSec && [candle.o, candle.h, candle.l, candle.c].every(Number.isFinite)) {
      if (candles.at(-1)?.t === t) candles[candles.length - 1] = candle;
      else candles.push(candle);
    }
  }
  return candles;
}

async function fetchMarket(def, interval) {
  const range = interval === '1h' ? '1mo' : '5d';
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(def.yahoo)}?interval=${interval}&range=${range}`;
  const res = await fetch(url, {
    headers: { 'user-agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`${def.symbol} Yahoo HTTP ${res.status}`);
  const json = await res.json();
  const result = json.chart?.result?.[0];
  if (!result) throw new Error(`${def.symbol} Yahoo returned no chart data`);
  const candles = normalizeYahooCandles(result, interval);
  const price = Number(result.meta?.regularMarketPrice ?? candles.at(-1)?.c);
  if (!(price > 0) || candles.length < 220) throw new Error(`${def.symbol} insufficient Yahoo ${interval} data (${candles.length} bars)`);
  return {
    ...def,
    price,
    changePct24h: Number(result.meta?.regularMarketChangePercent ?? NaN),
    candles,
    marketTime: Number(result.meta?.regularMarketTime ?? 0) * 1000,
  };
}

function conversion(def, price) {
  return def.symbol === 'USDJPY' ? price : 1;
}

export function forexPnl(def, pos, exitPrice) {
  const dir = pos.side === 'long' ? 1 : -1;
  return ((exitPrice - pos.entry) * dir * pos.qty) / conversion(def, exitPrice);
}

function journal(row) {
  const header = 'closed_at,symbol,side,entry,exit,qty,pnl_usd,why,reason\n';
  const esc = (v) => `"${String(v ?? '').replaceAll('"', '""')}"`;
  if (!fs.existsSync(journalFile)) fs.writeFileSync(journalFile, header, { mode: 0o600 });
  fs.appendFileSync(journalFile, [row.closedAt, row.symbol, row.side, row.entry, row.exit, row.qty, row.pnl.toFixed(4), row.why, esc(row.reason)].join(',') + '\n', { mode: 0o600 });
}

async function closePosition(cfg, state, save, def, price, why) {
  const pos = state.positions[def.symbol];
  if (!pos) return null;
  const exit = price + (pos.side === 'long' ? -def.spread / 2 : def.spread / 2);
  const pnl = forexPnl(def, pos, exit);
  state.paperEquity += pnl;
  delete state.positions[def.symbol];
  save();
  journal({
    closedAt: new Date().toISOString(), symbol: def.symbol, side: pos.side,
    entry: pos.entry, exit, qty: pos.qty, pnl, why, reason: pos.reason,
  });
  await alert(cfg, 'FOREX/Gold paper · swap UNVERIFIED (Yahoo, broker မဟုတ်)\n' + closeMm({
    mode: 'paper', symbol: def.symbol, side: pos.side, entry: pos.entry, exit, pnl, why,
    sl: pos.sl, tp: pos.exitChannel ? null : pos.tp, exitTrigger: pos.exitChannel ? pos.exitTrigger : null,
  }) + `\nEquity: ${state.paperEquity.toFixed(2)} USD`);
  return { symbol: def.symbol, side: pos.side, entry: pos.entry, exit, pnl, why };
}

// Size by modeled loss (stop + spread) within the given risk budget and the
// configured leverage ceiling (default 1x, was a hard-coded 10x).
export function forexQty(def, equity, riskPct, entry, stopDist, { budget = null, leverage = 1 } = {}) {
  const riskAmt = budget ?? (equity * Math.min(riskPct, 1)) / 100;
  const perUnit = stopDist + def.spread;
  let qty = (riskAmt * conversion(def, entry)) / perUnit;
  const capUsd = equity * leverageCeiling({ leverage }) * 0.95;
  const notionalUsd = (qty * entry) / conversion(def, entry);
  if (notionalUsd > capUsd) qty *= capUsd / notionalUsd;
  const actualRisk = (qty * perUnit) / conversion(def, entry);
  return { qty, riskAmt: actualRisk };
}

export async function runForexPaperTick(cfg = {}) {
  if (cfg.mode && cfg.mode !== 'paper') throw new Error('Forex paper trading is only available with MODE=paper');
  const startEquity = cfg.forexPaperBalance ?? 1000;
  const interval = cfg.forexInterval ?? '5m';
  const strategy = cfg.forexStrategy ?? 'combo'; // crypto Donchian breakout must not leak into Forex
  const riskPct = cfg.riskPct ?? 0.5;
  const maxOpen = cfg.maxOpen ?? 4;
  const maxTradesDay = cfg.maxTradesPerDay ?? 5;
  const dailyLossPct = Math.min(cfg.dailyLossPct ?? 2, 2);
  const symbols = cfg.forexSymbols?.length ? FOREX_SYMBOLS.filter((d) => cfg.forexSymbols.includes(d.symbol)) : FOREX_SYMBOLS;
  const entrySymbols = cfg.forexEntrySymbols?.length ? cfg.forexEntrySymbols : symbols.map((d) => d.symbol);
  const state = loadState(startEquity);
  const save = () => writeJsonAtomic(stateFile, state);
  checkDay(state.day, { dailyLossPct, maxTradesPerDay: maxTradesDay }, state.paperEquity, Date.now());
  const markets = [];
  const errors = [];
  for (const def of symbols) {
    try { markets.push(await fetchMarket(def, interval)); }
    catch (e) { errors.push(e.message); log(`FOREX ${def.symbol} data error: ${e.message}`); }
  }

  const closed = [];
  for (const market of markets) {
    const pos = state.positions[market.symbol];
    if (!pos) continue;
    const long = pos.side === 'long';
    if (long ? market.price <= pos.sl : market.price >= pos.sl) {
      closed.push(await closePosition(cfg, state, save, market, market.price, pos.trailAtr && (long ? pos.sl > pos.entry : pos.sl < pos.entry) ? 'TRAIL' : 'SL'));
    } else if (!pos.exitChannel && (long ? market.price >= pos.tp : market.price <= pos.tp)) {
      closed.push(await closePosition(cfg, state, save, market, market.price, 'TP'));
    }
  }

  const fxOpenRisk = () => totalOpenRisk(Object.values(state.positions), {
    toAccount: (v) => v, // stored riskAmt is already USD
  });
  checkDay(state.day, { dailyLossPct, maxTradesPerDay: maxTradesDay }, state.paperEquity, Date.now(), fxOpenRisk());

  for (const market of markets) {
    const last = market.candles.at(-1);
    if (!last || last.t === state.lastBarT[market.symbol]) continue;
    state.lastBarT[market.symbol] = last.t;
    const x = prepare(market.candles);
    const i = market.candles.length - 1;
    const pos = state.positions[market.symbol];
    const analysisOnly = !pos && !entrySymbols.includes(market.symbol);
    const sig = pos || analysisOnly ? null : signalAt(strategy, x, i, {
      allowShort: true,
      reverseSignals: (cfg.reverseSignals || cfg.reverseForexSignals) ?? false,
      feePct: 0.01,
      minRR: 1.5,
      minRRMeanrev: 1.0,
      trend: cfg.trend ?? { slAtr: 1.5, tpAtr: 3, adxMin: 0, slope: false, exit: 'trail', trailAtr: 3 },
      // Pattern entries must respect the EMA200 filter config; without this
      // they defaulted to ema:false and could enter counter-trend.
      pattern: cfg.pattern ?? { mode: 'bias', ema: true, trailAtr: 3, slAtr: 1.5 },
    });
    const fmt = fmtNum;
    const trend = last.c > x.ema200[i] ? 'above EMA200' : last.c < x.ema200[i] ? 'below EMA200' : 'at EMA200';
    const emaCross = x.ema20[i] > x.ema50[i] ? 'EMA20>EMA50' : x.ema20[i] < x.ema50[i] ? 'EMA20<EMA50' : 'EMA20=EMA50';
    log(`FOREX ${market.symbol} analyze ${interval} ${strategy}: close=${last.c.toFixed(market.digits)} ${trend} ${emaCross} RSI=${fmt(x.rsi[i], 1)} ADX=${fmt(x.adx[i], 1)} ATR=${fmt(x.atr[i], market.digits)} decision=${pos ? 'manage position' : analysisOnly ? 'analysis only, no entry' : sig ? `signal ${sig.side} (${sig.reason})` : 'no signal, wait'}`);

    if (pos?.exitChannel) {
      pos.exitTrigger = channelTrigger(x, i, pos.side);
      if (channelExitAt(x, i, pos.side)) closed.push(await closePosition(cfg, state, save, market, market.price, 'EXIT10'));
      continue;
    }
    if (pos?.trailAtr) {
      const atr = x.atr[i];
      if (Number.isFinite(atr)) {
        const candidate = pos.side === 'long' ? last.c - pos.trailAtr * atr : last.c + pos.trailAtr * atr;
        const nextSl = pos.side === 'long' ? Math.max(pos.sl, candidate) : Math.min(pos.sl, candidate);
        if (nextSl !== pos.sl) {
          pos.sl = nextSl;
          log(`FOREX ${market.symbol} trailing SL moved to ${nextSl.toFixed(market.digits)}`);
        }
      }
      continue;
    }
    if (pos || !sig) continue;
    const dir = sig.side === 'long' ? 1 : -1;
    const entry = market.price + dir * market.spread / 2;
    const sl = entry - dir * sig.stopDist;
    const blocked = state.day.halted ? 'UTC daily loss halt (2%)'
      : state.day.trades >= maxTradesDay ? `max ${maxTradesDay} trades/UTC day`
      : Object.keys(state.positions).length >= maxOpen ? `${maxOpen} positions open` : null;
    const budget = blocked ? 0 : candidateRiskBudget({
      equity: state.paperEquity, riskPct,
      openRisk: fxOpenRisk(), day: state.day, dailyLossPct,
    });
    if (blocked || !(budget > 0)) {
      const why = blocked ?? 'risk budget exhausted (total open 2% / UTC daily 2%)';
      log(`FOREX ${market.symbol} signal ${sig.side} skipped: ${why}`);
      await alert(cfg, 'FOREX/Gold paper\n' + signalSummaryMm({
        status: 'WATCH', symbol: market.symbol, side: sig.side, entry, sl,
        tps: sig.exitTrigger != null ? [] : [[sig.trailAtr ? 'TP1 (modeled, trailing)' : 'TP1', entry + dir * Math.min(sig.tpDist, 3 * sig.stopDist)]],
        exitTrigger: sig.exitTrigger ?? null, trailing: !!sig.trailAtr,
        reason: sig.reason, blocker: why, funding: 'swap UNVERIFIED (Yahoo Finance, broker swap မရှိ)',
      }));
      continue;
    }
    const { qty, riskAmt } = forexQty(market, state.paperEquity, riskPct, entry, sig.stopDist, { budget, leverage: cfg.leverage ?? 1 });
    if (!(qty > 0)) { log(`FOREX ${market.symbol} signal skipped: size 0 under leverage/risk cap`); continue; }
    const position = {
      symbol: market.symbol,
      side: sig.side,
      entry,
      qty,
      sl: entry - dir * sig.stopDist,
      tp: entry + dir * sig.tpDist,
      trailAtr: sig.trailAtr ?? null,
      exitChannel: sig.exitChannel ?? null, exitTrigger: sig.exitTrigger ?? null,
      riskAmt,
      reason: sig.reason,
      openedAt: Date.now(),
      barT: last.t,
    };
    state.positions[market.symbol] = position;
    state.day.trades += 1;
    save();
    await alert(cfg, 'FOREX/Gold paper ဖွင့်ပြီ\n' + signalSummaryMm({
      status: 'READY (paper)', symbol: market.symbol, side: sig.side, entry, sl: position.sl,
      tps: sig.exitTrigger != null ? [] : [[sig.trailAtr ? 'TP1 (modeled, trailing)' : 'TP1', entry + dir * Math.min(sig.tpDist, 3 * sig.stopDist)]],
      exitTrigger: sig.exitTrigger ?? null, trailing: !!sig.trailAtr, reason: sig.reason,
      funding: 'swap UNVERIFIED (Yahoo Finance, broker swap မရှိ)',
    }) + `\nQty ${qty.toFixed(4)} · modeled risk ${riskAmt.toFixed(2)} USD`);
  }

  state.heartbeat = Date.now();
  state.runtimeStatus = 'running';
  save();
  const journalLines = fs.existsSync(journalFile)
    ? fs.readFileSync(journalFile, 'utf8').trim().split('\n').filter(Boolean).length
    : 0;
  return {
    status: 'running',
    interval,
    strategy,
    entrySymbols,
    analysisOnlySymbols: symbols.map((d) => d.symbol).filter((x) => !entrySymbols.includes(x)),
    dataSource: `Yahoo Finance public ${interval} (Gold via GC futures proxy)`,
    paperEquity: state.paperEquity,
    positions: state.positions,
    day: state.day,
    journalLines,
    markets: markets.map(({ symbol, label, price, changePct24h, marketTime }) => ({ symbol, label, price, changePct24h, marketTime })),
    closed: closed.filter(Boolean),
    errors,
    heartbeat: state.heartbeat,
  };
}
