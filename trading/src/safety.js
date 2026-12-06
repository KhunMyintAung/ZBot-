import crypto from 'node:crypto';

export function accountFingerprint(apiKey) {
  if (!apiKey) throw new Error('Cannot identify the Binance account without BINANCE_API_KEY.');
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 24);
}

export function bindAccount(state, apiKey) {
  const fingerprint = accountFingerprint(apiKey);
  if (state.accountFingerprint && state.accountFingerprint !== fingerprint) {
    throw new Error('The saved bot state belongs to a different Binance API key/account. Refusing to trade; restore the matching key or reconcile the state manually.');
  }
  if (!state.accountFingerprint && Object.keys(state.positions ?? {}).length) {
    throw new Error('Existing position state has no account fingerprint. Refusing to assume it belongs to the configured Binance account; verify positions and migrate the state explicitly.');
  }
  state.accountFingerprint = fingerprint;
  return fingerprint;
}

export function validateFuturesPositions({ symbols, positions = {}, exchangePositions = [], dualSidePosition = false, rules = {} }) {
  if (dualSidePosition) {
    throw new Error('Binance Futures Hedge Mode is enabled. This bot only supports One-way Mode; disable Hedge Mode before starting.');
  }
  const liveRows = exchangePositions.filter((row) => Math.abs(Number(row.positionAmt)) > 0);
  for (const row of liveRows) {
    const symbol = row.symbol;
    const amount = Number(row.positionAmt);
    if (!symbols.includes(symbol)) {
      throw new Error(`Unmanaged Binance Futures position found for ${symbol} (${amount}). Add it to SYMBOLS or close/reconcile it before starting.`);
    }
    const local = positions[symbol];
    if (!local) {
      throw new Error(`Binance Futures has an open ${symbol} position (${amount}) but local state has none. Refusing new orders; reconcile it first.`);
    }
    const expectedSide = amount > 0 ? 'long' : 'short';
    if (local.side !== expectedSide) {
      throw new Error(`${symbol} side mismatch: saved state says ${local.side}, Binance says ${expectedSide}. Refusing to trade.`);
    }
    const step = Number(rules[symbol]?.stepSize) || 0;
    const tolerance = Math.max(step * 1.01, Math.abs(amount) * 1e-8, 1e-10);
    if (!Number.isFinite(Number(local.qty)) || Math.abs(Math.abs(amount) - Number(local.qty)) > tolerance) {
      throw new Error(`${symbol} quantity mismatch: saved state ${local.qty}, Binance ${Math.abs(amount)}. Refusing to trade.`);
    }
  }
  for (const symbol of Object.keys(positions)) {
    if (!symbols.includes(symbol)) {
      throw new Error(`Saved state contains an open ${symbol} position that is not in SYMBOLS. Refusing to trade.`);
    }
  }
  return true;
}
