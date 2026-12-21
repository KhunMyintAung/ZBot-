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
  if (!state.accountFingerprint && (Object.keys(state.positions ?? {}).length || state.pendingEntry)) {
    throw new Error('Existing position/entry state has no account fingerprint. Refusing to assume it belongs to the configured Binance account; verify positions and migrate the state explicitly.');
  }
  state.accountFingerprint = fingerprint;
  return fingerprint;
}

const finitePositive = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
const asBool = (v) => v === true || v === 'true' || v === 1 || v === '1';

export function validatePositionShape(symbol, pos, market = 'futures') {
  const errors = [];
  if (!pos || typeof pos !== 'object') errors.push(`${symbol} saved position is not an object`);
  else {
    if (!['long', 'short'].includes(pos.side)) errors.push(`${symbol} saved position side is invalid (${pos.side})`);
    if (market === 'spot' && pos.side !== 'long') errors.push(`${symbol} spot position must be long`);
    for (const field of ['qty', 'entry', 'sl', 'tp']) {
      if (!finitePositive(pos[field])) errors.push(`${symbol} saved position ${field} is invalid (${pos[field]})`);
    }
    if (!finitePositive(pos.riskAmt)) errors.push(`${symbol} saved position riskAmt is invalid (${pos.riskAmt})`);
    if (pos.side === 'long' && finitePositive(pos.entry) && finitePositive(pos.sl) && Number(pos.sl) >= Number(pos.entry)) {
      errors.push(`${symbol} long stop-loss must be below entry`);
    }
    if (pos.side === 'short' && finitePositive(pos.entry) && finitePositive(pos.sl) && Number(pos.sl) <= Number(pos.entry)) {
      errors.push(`${symbol} short stop-loss must be above entry`);
    }
  }
  if (errors.length) throw new Error(`Saved position state is unsafe:\n  - ${errors.join('\n  - ')}`);
  return true;
}

export function validateFuturesPositions({ symbols, positions = {}, exchangePositions = [], dualSidePosition = false, rules = {} }) {
  if (dualSidePosition) {
    throw new Error('Binance Futures Hedge Mode is enabled. This bot only supports One-way Mode; disable Hedge Mode before starting.');
  }
  for (const [symbol, pos] of Object.entries(positions)) {
    if (!symbols.includes(symbol)) {
      throw new Error(`Saved state contains an open ${symbol} position that is not in SYMBOLS. Refusing to trade.`);
    }
    validatePositionShape(symbol, pos, 'futures');
  }

  const liveBySymbol = new Map();
  for (const row of exchangePositions) {
    const amount = Number(row.positionAmt);
    if (!Number.isFinite(amount)) throw new Error(`Binance returned an invalid Futures position amount for ${row.symbol}`);
    if (Math.abs(amount) > 0) liveBySymbol.set(row.symbol, amount);
  }

  for (const [symbol, amount] of liveBySymbol) {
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
    if (Math.abs(Math.abs(amount) - Number(local.qty)) > tolerance) {
      throw new Error(`${symbol} quantity mismatch: saved state ${local.qty}, Binance ${Math.abs(amount)}. Refusing to trade.`);
    }
  }

  // The reverse mismatch matters just as much: a saved position that Binance no
  // longer has may have hit SL/TP, been liquidated, or been closed manually.
  // Do not invent an exit price or silently delete it at startup.
  for (const symbol of Object.keys(positions)) {
    if (!liveBySymbol.has(symbol)) {
      throw new Error(`Saved state has an open ${symbol} Futures position, but Binance reports no position. Refusing to trade; inspect the closing fill and protective orders on Binance, then reconcile state manually.`);
    }
  }
  return true;
}

// Deterministic client IDs make exit placement idempotent and let a restarted
// bot distinguish its own protective orders from manual orders on the symbol.
export function exitClientId(symbol, pos, kind, version = pos?.exitVersion ?? 0) {
  const digest = crypto.createHash('sha256')
    .update(`${symbol}|${Math.floor(Number(pos?.entryT) || 0)}|${kind}|${version}`)
    .digest('hex').slice(0, 14);
  return `zbx-${String(symbol).slice(0, 10)}-${kind}-${digest}`;
}

export const isBotExitClientId = (clientId) => /^zbx-/.test(String(clientId ?? ''));

export function normalizeFuturesExitOrder(order) {
  if (!order || typeof order !== 'object') return null;
  const isAlgo = order.algoId !== undefined || order.clientAlgoId !== undefined || order.algoStatus !== undefined;
  return {
    kind: isAlgo ? 'algo' : 'order',
    id: isAlgo ? order.algoId : order.orderId,
    clientId: isAlgo ? order.clientAlgoId : order.clientOrderId,
    symbol: order.symbol,
    type: order.type ?? order.orderType,
    side: order.side,
    triggerPrice: Number(order.triggerPrice ?? order.stopPrice),
    closePosition: asBool(order.closePosition),
    quantity: Number(order.quantity ?? order.origQty ?? 0),
    reduceOnly: asBool(order.reduceOnly),
    status: order.algoStatus ?? order.status,
  };
}

export function exitRefFromResponse(response, { symbol, type, side, triggerPrice, clientId }) {
  const ref = normalizeFuturesExitOrder(response) ?? {};
  return {
    kind: ref.kind ?? (response?.algoId !== undefined ? 'algo' : 'order'),
    id: ref.id ?? response?.algoId ?? response?.orderId ?? null,
    clientId: ref.clientId ?? response?.clientAlgoId ?? response?.clientOrderId ?? clientId,
    symbol,
    type,
    side,
    triggerPrice: Number(triggerPrice),
    closePosition: true,
  };
}

function expectedFuturesExits(symbol, pos) {
  const side = pos.side === 'long' ? 'SELL' : 'BUY';
  const exits = [{ key: 'sl', type: 'STOP_MARKET', side, triggerPrice: Number(pos.sl) }];
  if (!pos.trailAtr) exits.push({ key: 'tp', type: 'TAKE_PROFIT_MARKET', side, triggerPrice: Number(pos.tp) });
  return exits;
}

function exitMatches(ref, expected, pos, rules) {
  if (!ref || ref.symbol !== expected.symbol || ref.type !== expected.type || ref.side !== expected.side) return false;
  const tick = Number(rules?.tickSize) || 0;
  const tolerance = Math.max(tick * 1.01, Math.abs(expected.triggerPrice) * 1e-8, 1e-12);
  if (!Number.isFinite(ref.triggerPrice) || Math.abs(ref.triggerPrice - expected.triggerPrice) > tolerance) return false;
  const step = Number(rules?.stepSize) || 0;
  const qtyTolerance = Math.max(step * 1.01, Number(pos.qty) * 1e-8, 1e-12);
  return ref.closePosition || ref.quantity + qtyTolerance >= Number(pos.qty);
}

// Inspect, but do not mutate. Bot code decides whether to adopt, repair, cancel
// stale bot-owned orders, or refuse because a manual order is present.
export function inspectFuturesProtection({ symbol, position = null, openOrders = [], openAlgoOrders = [], rules = {} }) {
  const refs = [...openOrders, ...openAlgoOrders]
    .map(normalizeFuturesExitOrder)
    .filter((ref) => ref && ref.symbol === symbol);
  const result = { refs: {}, missing: [], unknown: [], staleBot: [], duplicates: [] };

  if (!position) {
    for (const ref of refs) {
      if (isBotExitClientId(ref.clientId)) result.staleBot.push(ref);
      else result.unknown.push(ref);
    }
    return result;
  }

  validatePositionShape(symbol, position, 'futures');
  const selected = new Set();
  for (const expected of expectedFuturesExits(symbol, position)) {
    const wanted = { ...expected, symbol };
    const stored = position.exits?.[expected.key];
    const candidates = refs.filter((ref) => exitMatches(ref, wanted, position, rules));
    candidates.sort((a, b) => {
      const score = (ref) => {
        if (stored && ((stored.id && String(ref.id) === String(stored.id)) || (stored.clientId && ref.clientId === stored.clientId))) return 0;
        if (ref.clientId === exitClientId(symbol, position, expected.key)) return 1;
        if (isBotExitClientId(ref.clientId)) return 2;
        return 3;
      };
      return score(a) - score(b);
    });
    const chosen = candidates[0];
    if (!chosen) {
      result.missing.push(expected.key);
      continue;
    }
    result.refs[expected.key] = chosen;
    selected.add(chosen);
    for (const extra of candidates.slice(1)) {
      selected.add(extra);
      if (isBotExitClientId(extra.clientId)) result.duplicates.push(extra);
      else result.unknown.push(extra);
    }
  }

  for (const ref of refs) {
    if (selected.has(ref)) continue;
    if (isBotExitClientId(ref.clientId)) result.duplicates.push(ref);
    else result.unknown.push(ref);
  }
  return result;
}

export function inspectSpotProtection({ symbol, position = null, balance = {}, openOrders = [], rules = {} }) {
  const free = Number(balance.free ?? 0);
  const locked = Number(balance.locked ?? 0);
  const total = free + locked;
  const result = {
    balance: { free, locked, total },
    stopOrder: null,
    missingStop: false,
    unknown: [],
    staleBot: [],
    errors: [],
  };
  const orders = (openOrders ?? []).filter((o) => o.symbol === symbol);

  if (!position) {
    for (const order of orders) {
      if (isBotExitClientId(order.clientOrderId)) result.staleBot.push(order);
      else result.unknown.push(order);
    }
    return result;
  }

  validatePositionShape(symbol, position, 'spot');
  const step = Number(rules.stepSize) || 0;
  const tolerance = Math.max(step * 1.01, Number(position.qty) * 1e-8, 1e-12);
  const storedId = position.exits?.sl?.id ?? position.stopOrderId;
  const storedClientId = position.exits?.sl?.clientId;
  const tick = Number(rules.tickSize) || 0;
  const priceTolerance = Math.max(tick * 1.01, Number(position.sl) * 1e-8, 1e-12);
  const candidates = orders.filter((order) => {
    if (storedId && String(order.orderId) === String(storedId)) return true;
    if (storedClientId && order.clientOrderId === storedClientId) return true;
    return order.type === 'STOP_LOSS_LIMIT' && order.side === 'SELL'
      && Math.abs(Number(order.stopPrice) - Number(position.sl)) <= priceTolerance
      && Number(order.origQty) + tolerance >= Number(position.qty);
  });
  candidates.sort((a, b) => {
    const score = (o) => (storedId && String(o.orderId) === String(storedId)) || (storedClientId && o.clientOrderId === storedClientId) ? 0
      : isBotExitClientId(o.clientOrderId) ? 1 : 2;
    return score(a) - score(b);
  });
  result.stopOrder = candidates[0] ?? null;
  result.missingStop = !result.stopOrder;
  // After a partial stop fill, the sold part is no longer in the base balance.
  const stopExecuted = Number(result.stopOrder?.executedQty ?? 0);
  const expectedBalance = Math.max(0, Number(position.qty) - Math.max(0, stopExecuted - Number(position.partialExit?.qty ?? 0)));
  if (!Number.isFinite(total) || total + tolerance < expectedBalance) {
    result.errors.push(`${symbol} spot balance ${total} is below expected remaining quantity ${expectedBalance}`);
  }
  const selected = new Set(candidates);
  for (const order of orders) {
    if (selected.has(order)) {
      if (order !== result.stopOrder && !isBotExitClientId(order.clientOrderId)) result.unknown.push(order);
      else if (order !== result.stopOrder) result.staleBot.push(order);
    } else if (isBotExitClientId(order.clientOrderId)) result.staleBot.push(order);
    else result.unknown.push(order);
  }
  return result;
}

export function validateApiRestrictions(restrictions, { market, requireIpRestrict = true } = {}) {
  if (!restrictions || typeof restrictions !== 'object') {
    throw new Error('Binance API-key permissions could not be verified. Refusing to trade live.');
  }
  const errors = [];
  const warnings = [];
  if (!asBool(restrictions.enableReading)) errors.push('API key reading permission is OFF');
  if (market === 'futures' && !asBool(restrictions.enableFutures)) errors.push('API key Futures trading permission is OFF');
  if (market === 'spot' && !asBool(restrictions.enableSpotAndMarginTrading)) errors.push('API key Spot trading permission is OFF');
  if (asBool(restrictions.enableWithdrawals)) errors.push('API key withdrawals are ON');
  if (asBool(restrictions.enableInternalTransfer)) errors.push('API key internal transfers are ON');
  if (asBool(restrictions.permitsUniversalTransfer)) errors.push('API key universal transfers are ON');
  if (requireIpRestrict && !asBool(restrictions.ipRestrict)) errors.push('API key has no IP restriction');
  const expiry = Number(restrictions.tradingAuthorityExpirationTime);
  if (Number.isFinite(expiry) && expiry > 0 && expiry <= Date.now()) errors.push('API key trading authority has expired');

  const other = [
    ['enableMargin', 'Margin'], ['enableVanillaOptions', 'Options'],
    ['enablePortfolioMarginTrading', 'Portfolio Margin'], ['enableFixApiTrade', 'FIX trading'],
  ].filter(([key]) => asBool(restrictions[key])).map(([, label]) => label);
  if (market === 'futures' && asBool(restrictions.enableSpotAndMarginTrading)) other.push('Spot');
  if (market === 'spot' && asBool(restrictions.enableFutures)) other.push('Futures');
  if (other.length) warnings.push(`API key also has ${[...new Set(other)].join(', ')} permission; a dedicated key for this bot is safer`);

  if (errors.length) {
    throw new Error(`Unsafe Binance API key:\n  - ${errors.join('\n  - ')}\nFix the key in Binance API Management before starting.`);
  }
  return { warnings };
}

export function inspectSymbolConfigs({
  symbols, configs = [], marginType = 'isolated', leverage, positions = {}, openOrderSymbols = new Set(),
}) {
  const bySymbol = new Map((Array.isArray(configs) ? configs : [configs]).filter(Boolean).map((c) => [c.symbol, c]));
  const wantedMargin = String(marginType).toUpperCase();
  const actions = [];
  const errors = [];
  for (const symbol of symbols) {
    const current = bySymbol.get(symbol);
    if (!current) {
      errors.push(`${symbol} symbol configuration was not returned by Binance`);
      continue;
    }
    const currentMargin = String(current.marginType ?? '').toUpperCase();
    const currentLeverage = Number(current.leverage);
    const marginMismatch = currentMargin !== wantedMargin;
    const leverageMismatch = currentLeverage !== Number(leverage);
    if (!marginMismatch && !leverageMismatch) continue;
    const busy = Boolean(positions[symbol]) || openOrderSymbols.has(symbol);
    if (busy) {
      errors.push(
        `${symbol} is ${currentMargin || 'unknown'} ${currentLeverage}x on Binance but config wants ${wantedMargin} ${leverage}x; `
        + 'the bot will not change margin/leverage while a position or open order exists',
      );
    } else {
      actions.push({ symbol, setMargin: marginMismatch, setLeverage: leverageMismatch, currentMargin, currentLeverage });
    }
  }
  return { actions, errors };
}
