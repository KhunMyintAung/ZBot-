import { prepare, signalAt, channelExitAt, WARMUP } from './strategies.js';
import { sizeForRisk, modeledLossPerUnit, candidateRiskBudget, totalOpenRisk, maxNotional, checkDay } from './risk.js';

// Portfolio simulation over one or more coins sharing ONE account:
//  - signal on the close of bar i, entry at the OPEN of bar i+1 (+ slippage)
//  - SL/TP checked on each bar's high/low; if both are touched in one bar, assume SL (worst case)
//  - fees charged on entry and exit notional
//  - shared equity, shared notional cap, MAX_OPEN_POSITIONS, same daily kill switch as the live bot
export function backtestPortfolio(series, cfg) {
  const syms = Object.keys(series);
  const X = {}, at = {};
  for (const s of syms) {
    X[s] = prepare(series[s]);
    at[s] = new Map(series[s].map((k, i) => [k.t, i]));
  }
  const times = [...new Set(syms.flatMap((s) => series[s].map((k) => k.t)))].sort((a, b) => a - b);

  const fee = cfg.feePct / 100, slip = (cfg.slippagePct + (cfg.spreadPct ?? 0) / 2) / 100; // slippage + half spread
  let equity = cfg.startBalance, peak = equity, maxDD = 0;
  const pos = {}, pending = {}, pendingExit = {};
  const day = {};
  const trades = [];
  // DBS rule: after N losses in a row, stop opening trades for a while (cfg.lossStreak, cfg.lossPauseH).
  let streak = 0, pauseUntil = 0;
  const openNotional = () => Object.values(pos).reduce((a, p) => a + p.qty * p.entry, 0);
  const openCount = () => Object.keys(pos).length + Object.keys(pending).length;

  const close = (s, k, exitRaw, why) => {
    const p = pos[s];
    const dir = p.side === 'long' ? 1 : -1;
    const exit = exitRaw * (1 - dir * slip);
    const funding = fundingCost(cfg, s, p, k.t);
    const pnl = (exit - p.entry) * p.qty * dir - (p.entry + exit) * p.qty * fee - funding;
    equity += pnl;
    peak = Math.max(peak, equity);
    maxDD = Math.max(maxDD, (peak - equity) / peak);
    trades.push({ ...p, symbol: s, exit, exitT: k.t, pnl, funding, R: pnl / p.riskAmt, why, equity });
    streak = pnl < 0 ? streak + 1 : 0;
    if (cfg.lossStreak && streak >= cfg.lossStreak) { pauseUntil = k.t + (cfg.lossPauseH ?? 24) * 3600e3; streak = 0; }
    delete pos[s];
  };

  for (const t of times) {
    // 1. fills and exits for every coin that has this bar
    for (const s of syms) {
      const i = at[s].get(t);
      if (i === undefined || i < (cfg.strategy === 'breakout4h' ? 21 : WARMUP)) continue;
      const k = series[s][i], x = X[s];

      if (pendingExit[s] && pos[s]) { close(s, k, k.o, pendingExit[s]); delete pendingExit[s]; }
      if (pending[s]) {
        const sig = pending[s];
        delete pending[s];
        const dir = sig.side === 'long' ? 1 : -1;
        const entry = k.o * (1 + dir * slip);
        const sl = entry - dir * sig.stopDist;
        const room = maxNotional(cfg, equity) - openNotional();
        const openRisk = totalOpenRisk(Object.values(pos), { feePct: cfg.feePct, slippagePct: cfg.slippagePct + (cfg.spreadPct ?? 0) / 2 });
        const budget = candidateRiskBudget({ equity, riskPct: Math.min(cfg.riskPct, ['breakout4h', 'breakout1h'].includes(cfg.strategy) ? 0.5 : cfg.riskPct), openRisk, day, dailyLossPct: cfg.dailyLossPct });
        const qty = room > 0 ? sizeForRisk({ riskAmt: budget, entry, stop: sl, feePct: cfg.feePct, slippagePct: cfg.slippagePct + (cfg.spreadPct ?? 0) / 2, maxNotional: room }) : 0;
        if (qty > 0) {
          pos[s] = {
            side: sig.side, entry, qty, entryT: k.t, reason: sig.reason, sl,
            tp: entry + dir * sig.tpDist,
            riskAmt: qty * modeledLossPerUnit({ entry, stop: sl, feePct: cfg.feePct, slippagePct: cfg.slippagePct + (cfg.spreadPct ?? 0) / 2 }),
            trailAtr: sig.trailAtr, exitChannel: sig.exitChannel, exitTrigger: sig.exitTrigger, best: entry,
          };
        }
      }

      const p = pos[s];
      if (p) {
        const L = p.side === 'long';
        if (L ? k.o <= p.sl : k.o >= p.sl) close(s, k, k.o, 'SL (gap)');
        else if (L ? k.o >= p.tp : k.o <= p.tp) close(s, k, k.o, 'TP (gap)');
        else if (L ? k.l <= p.sl : k.h >= p.sl) close(s, k, p.sl, p.trailAtr && (L ? p.sl > p.entry : p.sl < p.entry) ? 'TRAIL' : 'SL');
        else if (L ? k.h >= p.tp : k.l <= p.tp) close(s, k, p.tp, 'TP');
        if (pos[s]?.exitChannel) {
          const ex10 = channelExitAt(x, i, pos[s].side);
          if (ex10) pendingExit[s] = 'EXIT10 (10-candle)';
          pos[s].exitTrigger = pos[s].side === 'long' ? x.dc10.lower[i] : x.dc10.upper[i];
        }
        // Chandelier trailing stop: moves only in the trade's favour, used from the NEXT bar.
        if (pos[s]?.trailAtr && Number.isFinite(x.atr[i])) pos[s].sl = trailStop(pos[s], k.h, k.l, x.atr[i]);
      }
    }

    // 2. new signals on this bar's close
    for (const s of syms) {
      const i = at[s].get(t);
      if (i === undefined || pos[s] || pending[s] || i >= series[s].length - 1) continue;
      if (openCount() >= cfg.maxOpen) break;
      if (t < pauseUntil) break;
      const openRiskNow = totalOpenRisk([...Object.values(pos), ...Object.values(pending).map((g) => ({ entry: series[s][i].c, sl: series[s][i].c - (g.side === 'long' ? 1 : -1) * g.stopDist, qty: 0, riskAmt: (equity * cfg.riskPct) / 100 }))], { feePct: cfg.feePct });
      const gate = checkDay(day, cfg, equity, series[s][i].closeT, Number.isFinite(openRiskNow) ? openRiskNow : Infinity);
      if (!gate.ok) break;
      const sig = signalAt(cfg.strategy, X[s], i, cfg);
      // optional outside-data filter (news / sentiment), research only
      if (sig && cfg.filter && !cfg.filter(s, sig, series[s][i].closeT)) continue;
      if (sig) { pending[s] = sig; day.trades++; }
    }
  }
  for (const s of Object.keys(pos)) close(s, series[s].at(-1), series[s].at(-1).c, 'end of data');

  return { trades, finalEquity: equity, maxDD };
}

export const backtest = (candles, cfg) => backtestPortfolio({ [cfg.symbol]: candles }, cfg);

// Shared with the live bot. Mutates pos.best, returns the new stop price.
export function trailStop(pos, high, low, atr) {
  if (pos.side === 'long') {
    pos.best = Math.max(pos.best, high);
    return Math.max(pos.sl, pos.best - pos.trailAtr * atr);
  }
  pos.best = Math.min(pos.best, low);
  return Math.min(pos.sl, pos.best + pos.trailAtr * atr);
}

export function summarize(trades, startBalance, maxDD) {
  const wins = trades.filter((t) => t.pnl > 0);
  const grossW = wins.reduce((s, t) => s + t.pnl, 0);
  const grossL = -trades.filter((t) => t.pnl <= 0).reduce((s, t) => s + t.pnl, 0);
  const net = trades.reduce((s, t) => s + t.pnl, 0);
  return {
    trades: trades.length,
    winRate: trades.length ? (wins.length / trades.length) * 100 : 0,
    profitFactor: grossL ? grossW / grossL : (grossW ? Infinity : 0),
    netPnl: net,
    netPct: (net / startBalance) * 100,
    sumR: trades.reduce((s, t) => s + t.R, 0),
    avgR: trades.length ? trades.reduce((s, t) => s + t.R, 0) / trades.length : 0,
    maxDDPct: maxDD === undefined ? undefined : maxDD * 100,
  };
}

// Funding cost (positive = paid). Historical events from Binance fundingRate
// when cfg.fundingEvents[symbol] is supplied; else an explicit assumed rate
// cfg.fundingPct8h per 8h; else 0 and the report must label it UNVERIFIED.
export function fundingCost(cfg, symbol, pos, exitT) {
  const dir = pos.side === 'long' ? 1 : -1;
  const events = cfg.fundingEvents?.[symbol];
  if (events?.length) {
    return events.filter((e) => e.t > pos.entryT && e.t <= exitT)
      .reduce((a, e) => a + dir * e.rate * pos.qty * pos.entry, 0);
  }
  if (Number.isFinite(cfg.fundingPct8h)) {
    const periods = Math.max(0, (exitT - pos.entryT) / (8 * 3600e3));
    return dir * (cfg.fundingPct8h / 100) * periods * pos.qty * pos.entry;
  }
  return 0;
}
export const fundingVerified = (cfg) => !!cfg.fundingEvents || Number.isFinite(cfg.fundingPct8h);

// Final-6-months untouched holdout summary (judge Donchian breakout on this).
export function holdoutSummary(trades, startBalance, endT) {
  const from = endT - 182.5 * 86400e3;
  return { from, ...summarize(trades.filter((t) => t.entryT >= from), startBalance) };
}
