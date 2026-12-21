import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.js';
import { prepare, signalAt } from './strategies.js';
import { writeJsonAtomic } from './persistence.js';
import { log, alert } from './notify.js';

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

function dayKey(now = Date.now()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Rangoon', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(now));
}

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
  await alert(cfg, `FOREX ${def.symbol} closed ${pos.side} entry=${pos.entry} exit=${exit.toFixed(def.digits)} pnl=${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)} USD why=${why} equity=${state.paperEquity.toFixed(2)}`);
  return { symbol: def.symbol, side: pos.side, entry: pos.entry, exit, pnl, why };
}

export function forexQty(def, equity, riskPct, entry, stopDist) {
  const riskAmt = equity * riskPct / 100;
  let qty = (riskAmt * conversion(def, entry)) / stopDist;
  const notionalUsd = (qty * entry) / conversion(def, entry);
  const maxNotional = equity * 10;
  if (notionalUsd > maxNotional) qty *= maxNotional / notionalUsd;
  return { qty, riskAmt };
}

export async function runForexPaperTick(cfg = {}) {
  if (cfg.mode && cfg.mode !== 'paper') throw new Error('Forex paper trading is only available with MODE=paper');
  const startEquity = cfg.forexPaperBalance ?? 1000;
  const interval = cfg.forexInterval ?? '5m';
  const strategy = cfg.strategy ?? 'combo';
  const riskPct = cfg.riskPct ?? 0.5;
  const maxOpen = cfg.maxOpen ?? 4;
  const maxTradesDay = cfg.maxTradesPerDay ?? 5;
  const dailyLossPct = cfg.dailyLossPct ?? 3;
  const symbols = cfg.forexSymbols?.length ? FOREX_SYMBOLS.filter((d) => cfg.forexSymbols.includes(d.symbol)) : FOREX_SYMBOLS;
  const state = loadState(startEquity);
  const save = () => writeJsonAtomic(stateFile, state);
  const today = dayKey();
  if (state.day.key !== today) {
    state.day = { key: today, startEquity: state.paperEquity, trades: 0, halted: false };
  }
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
    } else if (long ? market.price >= pos.tp : market.price <= pos.tp) {
      closed.push(await closePosition(cfg, state, save, market, market.price, 'TP'));
    }
  }

  const dayPnlPct = state.day.startEquity > 0
    ? ((state.paperEquity - state.day.startEquity) / state.day.startEquity) * 100
    : 0;
  if (dayPnlPct <= -dailyLossPct) state.day.halted = true;

  for (const market of markets) {
    const last = market.candles.at(-1);
    if (!last || last.t === state.lastBarT[market.symbol]) continue;
    state.lastBarT[market.symbol] = last.t;
    const x = prepare(market.candles);
    const i = market.candles.length - 1;
    const pos = state.positions[market.symbol];
    const sig = pos ? null : signalAt(strategy, x, i, {
      allowShort: true,
      feePct: 0.01,
      minRR: 1.5,
      minRRMeanrev: 1.0,
      trend: cfg.trend ?? { slAtr: 1.5, tpAtr: 3, adxMin: 0, slope: false, exit: 'trail', trailAtr: 3 },
    });
    const fmt = (v, d = 2) => Number.isFinite(v) ? v.toFixed(d) : 'n/a';
    const trend = last.c > x.ema200[i] ? 'above EMA200' : last.c < x.ema200[i] ? 'below EMA200' : 'at EMA200';
    const emaCross = x.ema20[i] > x.ema50[i] ? 'EMA20>EMA50' : x.ema20[i] < x.ema50[i] ? 'EMA20<EMA50' : 'EMA20=EMA50';
    log(`FOREX ${market.symbol} analyze ${interval} ${strategy}: close=${last.c.toFixed(market.digits)} ${trend} ${emaCross} RSI=${fmt(x.rsi[i], 1)} ADX=${fmt(x.adx[i], 1)} ATR=${fmt(x.atr[i], market.digits)} decision=${pos ? 'manage position' : sig ? `signal ${sig.side} (${sig.reason})` : 'no signal, wait'}`);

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
    if (state.day.halted) { log(`FOREX ${market.symbol} signal ${sig.side} skipped: daily loss halt`); continue; }
    if (state.day.trades >= maxTradesDay) { log(`FOREX ${market.symbol} signal ${sig.side} skipped: max ${maxTradesDay} trades/day`); continue; }
    if (Object.keys(state.positions).length >= maxOpen) { log(`FOREX ${market.symbol} signal ${sig.side} skipped: ${maxOpen} positions open`); continue; }

    const dir = sig.side === 'long' ? 1 : -1;
    const entry = market.price + dir * market.spread / 2;
    const { qty, riskAmt } = forexQty(market, state.paperEquity, riskPct, entry, sig.stopDist);
    const position = {
      symbol: market.symbol,
      side: sig.side,
      entry,
      qty,
      sl: entry - dir * sig.stopDist,
      tp: entry + dir * sig.tpDist,
      trailAtr: sig.trailAtr ?? null,
      riskAmt,
      reason: sig.reason,
      openedAt: Date.now(),
      barT: last.t,
    };
    state.positions[market.symbol] = position;
    state.day.trades += 1;
    save();
    await alert(cfg, `FOREX ${market.symbol} opened ${sig.side} entry=${entry.toFixed(market.digits)} qty=${qty.toFixed(4)} SL=${position.sl.toFixed(market.digits)} TP=${position.tp.toFixed(market.digits)} risk=${riskAmt.toFixed(2)} USD reason=${sig.reason}`);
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
