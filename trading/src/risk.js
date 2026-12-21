// Shared risk math (ZBot Trading Skill v1.1): per-setup risk, total open
// risk and the UTC daily-loss halt live here so crypto, Forex and backtest
// sizing cannot drift apart.
export const MAX_SETUP_RISK_PCT = 1;
export const MAX_TOTAL_OPEN_RISK_PCT = 2;
export const MAX_DAILY_LOSS_PCT = 2;
const finite = (v) => Number.isFinite(v);

// Modeled loss per unit if the stop fills: stop distance plus entry/exit
// fees, adverse slippage and spread, in price terms.
export function modeledLossPerUnit({ entry, stop, feePct = 0, slippagePct = 0, spread = 0 }) {
  if (![entry, stop].every(finite) || entry <= 0) return NaN;
  return Math.abs(entry - stop) + Math.abs(entry) * ((feePct * 2 + slippagePct) / 100) + Math.abs(spread || 0);
}

// Quantity whose modeled stop loss equals riskAmt, capped by notional and
// rounded down to qtyStep. Returns 0 when inputs cannot be verified.
export function sizeForRisk({ riskAmt, entry, stop, feePct, slippagePct, spread, maxNotional: cap, qtyStep }) {
  const perUnit = modeledLossPerUnit({ entry, stop, feePct, slippagePct, spread });
  if (!(riskAmt > 0) || !(perUnit > 0) || !(entry > 0)) return 0;
  let qty = riskAmt / perUnit;
  if (finite(cap)) qty = Math.min(qty, Math.max(0, cap) / entry);
  if (qtyStep > 0) qty = Math.floor(qty / qtyStep) * qtyStep;
  return qty > 0 ? qty : 0;
}

export const leverageCeiling = (cfg) => (Number.isFinite(Number(cfg?.leverage)) && Number(cfg.leverage) >= 1 ? Number(cfg.leverage) : 1);

// Effective-notional ceiling: configured leverage (default 1x), 5% buffer
// for fees/margin. Spot is always 1x.
export function maxNotional(cfg, equity) {
  if (!(equity > 0)) return 0;
  const lev = cfg?.market === 'futures' || cfg?.forex ? leverageCeiling(cfg) : 1;
  return equity * lev * 0.95;
}

// Modeled remaining loss of one open/pending position. Stored riskAmt wins;
// otherwise derive from entry/SL. NaN = unverifiable, callers fail closed.
export function positionRisk(pos, { feePct = 0, slippagePct = 0, spread = 0, toAccount = (v) => v } = {}) {
  if (!pos) return NaN;
  if (finite(pos.riskAmt) && pos.riskAmt >= 0) return pos.riskAmt;
  const perUnit = modeledLossPerUnit({ entry: pos.entry, stop: pos.sl, feePct, slippagePct, spread });
  return perUnit > 0 && pos.qty > 0 ? toAccount(perUnit * pos.qty) : NaN;
}

export function totalOpenRisk(positions, opts = {}) {
  let total = 0;
  for (const pos of positions ?? []) {
    const r = positionRisk(pos, opts);
    if (!finite(r)) return NaN;
    total += r;
  }
  return total;
}

// Smallest remaining budget across per-setup, total-open and UTC daily
// limits. Daily room is of day-start equity minus observed decline
// (floored at 0) minus risk already open.
export function candidateRiskBudget({ equity, riskPct, openRisk = 0, day, dailyLossPct = MAX_DAILY_LOSS_PCT }) {
  if (!(equity > 0) || !(riskPct > 0) || !finite(openRisk)) return 0;
  const setup = (equity * Math.min(riskPct, MAX_SETUP_RISK_PCT)) / 100;
  const totalRoom = (equity * MAX_TOTAL_OPEN_RISK_PCT) / 100 - openRisk;
  let dailyRoom = Infinity;
  if (day && day.startEquity > 0) {
    const decline = Math.max(0, day.startEquity - equity);
    dailyRoom = (day.startEquity * Math.min(dailyLossPct, MAX_DAILY_LOSS_PCT)) / 100 - decline - openRisk;
  }
  return Math.max(0, Math.min(setup, totalRoom, dailyRoom));
}

export const utcDayKey = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
// Human/reporting day in Myanmar time; risk halts use the UTC day.
export const mmtDayKey = (ms = Date.now()) => new Date(ms + 6.5 * 3600_000).toISOString().slice(0, 10);
export const dayKey = utcDayKey;

// UTC daily kill switch. `day` is mutable { key, startEquity, trades, halted }.
// State written with an old Myanmar day key rolls over once on key mismatch.
// projectedLoss = modeled stop loss of open + pending + candidate.
export function checkDay(day, cfg, equity, nowMs = Date.now(), projectedLoss = 0) {
  if (!finite(equity) || equity <= 0) {
    day.halted = true;
    return { ok: false, reason: `invalid account equity (${equity}); refusing new trades`, justHalted: true };
  }
  const k = utcDayKey(nowMs);
  if (day.key !== k) Object.assign(day, { key: k, startEquity: equity, trades: 0, halted: false });
  if (!(day.startEquity > 0)) day.startEquity = equity;
  if (day.halted) return { ok: false, reason: 'halted for this UTC day' };
  const limitPct = Math.min(cfg.dailyLossPct ?? MAX_DAILY_LOSS_PCT, MAX_DAILY_LOSS_PCT);
  const decline = Math.max(0, day.startEquity - equity);
  const projected = finite(projectedLoss) ? Math.max(0, projectedLoss) : Infinity;
  const realizedPct = (decline / day.startEquity) * 100;
  if (((decline + projected) / day.startEquity) * 100 >= limitPct) {
    // Latch only on realized decline; a projected-only breach blocks this
    // candidate without halting the day if positions later close well.
    if (realizedPct >= limitPct) day.halted = true;
    return { ok: false, justHalted: day.halted,
      reason: `UTC daily loss ${realizedPct.toFixed(2)}% + projected ${((projected / day.startEquity) * 100).toFixed(2)}% >= ${limitPct}%` };
  }
  if (day.trades >= cfg.maxTradesPerDay) return { ok: false, reason: `max ${cfg.maxTradesPerDay} trades this UTC day` };
  return { ok: true };
}
