import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STATE_DIR } from './config.js';
import { Binance, floorTo, roundTo } from './binance.js';
import { prepare, signalAt, channelExitAt, channelTrigger } from './strategies.js';
import { sizeForRisk, modeledLossPerUnit, candidateRiskBudget, totalOpenRisk, maxNotional, checkDay } from './risk.js';
import { log, alert, alertButtons, journal, groupSignal, groupPhoto, alertPhoto } from './notify.js';
import { runForexPaperTick } from './forex.js';
import { openMm, closeMm, reasonMm, whyMm, sideMm, sideIcon, priceStr, startMm, signalSummaryMm, fmtNum } from './plain.js';
import { trailStop } from './backtest.js';
import { fngNow, sentimentBlock } from './fa.js';
import { acquireLock, readControl, pendingCommands, processCommands, recoverCommands } from './control.js';
import {
  bindAccount, validateFuturesPositions, validatePositionShape, inspectFuturesProtection,
  inspectSpotProtection, validateApiRestrictions, inspectSymbolConfigs, exitClientId,
  exitRefFromResponse,
} from './safety.js';
import { writeJsonAtomic } from './persistence.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (value) => structuredClone(value);
const costOpts = (cfg) => ({ feePct: cfg.feePct, slippagePct: cfg.slippagePct + (cfg.spreadPct ?? 0) / 2 });
const openRiskOf = (cfg, state) => totalOpenRisk(Object.values(state.positions ?? {}), costOpts(cfg));

function permanentError(message) {
  const error = new Error(message);
  error.permanent = true;
  return error;
}

const isUnknownOrderError = (e) => [-2011, -2013, -404].includes(e?.code)
  || /unknown order|order does not exist|no such order/i.test(e?.message ?? '');

function setReconcileBlock(state, save, symbol, reason) {
  const signature = `${symbol}:${reason}`;
  const changed = state.reconcileBlock?.signature !== signature;
  state.reconcileBlock = { symbol, reason, signature, at: Date.now() };
  save();
  return changed;
}

function clearReconcileBlock(state, save, symbol) {
  if (state.reconcileBlock?.symbol === symbol) {
    delete state.reconcileBlock;
    save();
  }
}

function addOrphanExits(state, symbol, refs) {
  const list = (refs ?? []).filter(Boolean);
  if (!list.length) return;
  state.orphanExits ??= {};
  const existing = state.orphanExits[symbol] ?? [];
  const key = (ref) => `${ref.kind}:${ref.id ?? ''}:${ref.clientId ?? ''}`;
  const seen = new Set(existing.map(key));
  state.orphanExits[symbol] = [...existing, ...list.filter((ref) => !seen.has(key(ref)))];
}

async function cancelExitRef(cfg, ex, ref) {
  if (!ref) return;
  try {
    if (ref.kind === 'algo') await ex.cancelAlgoOrder({ algoId: ref.id, clientAlgoId: ref.clientId });
    else await ex.cancelOrder(cfg.symbol, { orderId: ref.id, clientOrderId: ref.clientId });
  } catch (e) {
    if (!isUnknownOrderError(e)) throw e;
  }
}

async function cancelExitRefs(cfg, ex, refs) {
  const failures = [];
  for (const ref of (refs ?? []).filter(Boolean)) {
    try { await cancelExitRef(cfg, ex, ref); }
    catch (e) { failures.push({ ref, error: e }); }
  }
  if (failures.length) {
    const error = new Error(`Could not cancel ${failures.length} protective order(s) for ${cfg.symbol}: ${failures.map((f) => f.error.message).join('; ')}`);
    error.failures = failures;
    throw error;
  }
}

const trackedExitRefs = (pos) => Object.values(pos?.exits ?? {}).filter(Boolean);

function confirmedFuturesClose(order, symbol, pos) {
  const qty = Number(pos.originalQty ?? pos.qty);
  const filled = Number(order?.executedQty);
  const exit = Number(order?.avgPrice);
  const side = pos.side === 'long' ? 'SELL' : 'BUY';
  if (order?.status !== 'FILLED' || order.symbol !== symbol || order.side !== side) return null;
  if (!(qty > 0 && filled > 0 && Number.isFinite(exit) && exit > 0)) return null;
  if (Math.abs(filled - qty) > Math.max(qty * 1e-8, 1e-12)) return null;
  const closedT = Number(order.updateTime);
  return {
    exit, qty: filled,
    ...(Number.isFinite(closedT) && closedT >= pos.entryT ? { closedT } : {}),
  };
}

async function trackedFuturesClose(cfg, ex, pos) {
  const refs = Object.entries(pos.exits ?? {}).filter(([, ref]) => ref?.id || ref?.clientId);
  const results = await Promise.allSettled(refs.map(async ([key, ref]) => {
    let orderId = ref.id;
    if (ref.kind === 'algo') {
      const algo = await ex.futuresAlgoOrder({ algoId: ref.id, clientAlgoId: ref.clientId });
      if (algo?.symbol !== cfg.symbol || !/^[1-9]\d*$/.test(String(algo.actualOrderId))) return null;
      orderId = algo.actualOrderId;
    }
    const order = await ex.futuresOrder(cfg.symbol, { orderId, clientOrderId: ref.clientId });
    const close = confirmedFuturesClose(order, cfg.symbol, pos);
    if (!close) return null;
    const trailingGain = pos.trailAtr && (pos.side === 'long' ? close.exit > pos.entry : close.exit < pos.entry);
    return { ...close, why: key === 'tp' ? 'TP' : trailingGain ? 'TRAIL' : 'SL' };
  }));
  const matches = results.filter((result) => result.status === 'fulfilled' && result.value);
  return matches.length === 1 ? matches[0].value : null;
}

// Place protective exits without mutating pos. The caller commits the returned
// refs to state only after Binance accepts them. If a later exit fails, exits
// placed by this call are rolled back so a retry cannot duplicate protection.
export async function placeExits(cfg, ex, rules, pos, { only = null, version = pos.exitVersion ?? 0 } = {}) {
  const wanted = only ? new Set(only) : null;
  const refs = {};
  try {
    if (cfg.market === 'futures') {
      const side = pos.side === 'long' ? 'SELL' : 'BUY';
      const exits = [
        { key: 'sl', type: 'STOP_MARKET', triggerPrice: pos.sl },
        ...(!pos.trailAtr && !pos.exitChannel ? [{ key: 'tp', type: 'TAKE_PROFIT_MARKET', triggerPrice: pos.tp }] : []),
      ];
      for (const exit of exits) {
        if (wanted && !wanted.has(exit.key)) continue;
        const clientId = exitClientId(cfg.symbol, pos, exit.key, version);
        const response = await ex.futuresExit(cfg.symbol, side, exit.type, exit.triggerPrice, { clientAlgoId: clientId });
        refs[exit.key] = exitRefFromResponse(response, {
          symbol: cfg.symbol, type: exit.type, side, triggerPrice: exit.triggerPrice, clientId,
        });
      }
    } else if (!wanted || wanted.has('sl')) {
      const clientId = exitClientId(cfg.symbol, pos, 'sl', version);
      const limit = roundTo(pos.sl * 0.995, rules.tickSize); // 0.5% below stop for a fast drop
      const response = await ex.spotStopLoss(cfg.symbol, pos.qty, pos.sl, limit, { clientOrderId: clientId });
      refs.sl = {
        kind: 'order',
        id: response.orderId,
        clientId: response.clientOrderId ?? clientId,
        symbol: cfg.symbol,
        type: 'STOP_LOSS_LIMIT',
        side: 'SELL',
        triggerPrice: pos.sl,
        quantity: pos.qty,
      };
    }
    return refs;
  } catch (error) {
    const placed = Object.values(refs);
    if (placed.length) {
      try { await cancelExitRefs(cfg, ex, placed); }
      catch (rollbackError) {
        error.message += `; rollback of newly placed exit(s) also failed: ${rollbackError.message}`;
        error.placedExits = placed;
      }
    }
    throw error;
  }
}

function commitExitRefs(pos, refs, version = pos.exitVersion ?? 0) {
  pos.exits = { ...(pos.exits ?? {}), ...refs };
  pos.exitVersion = version;
  if (refs.sl?.id) pos.stopOrderId = refs.sl.id;
  delete pos.protectionError;
}

async function inspectAndRepairFuturesProtection(cfg, ex, rules, state, save, {
  repair = true, cancelStale = true, refuseUnknown = false, positionOverride = undefined,
} = {}) {
  const symbol = cfg.symbol;
  const pos = positionOverride !== undefined ? positionOverride : (state.positions[symbol] ?? null);
  const [openOrders, openAlgoOrders] = await Promise.all([
    ex.futuresOpenOrders(symbol),
    ex.futuresOpenAlgoOrders(symbol),
  ]);
  const inspection = inspectFuturesProtection({ symbol, position: pos, openOrders, openAlgoOrders, rules });

  if (inspection.unknown.length) {
    const description = inspection.unknown.map((o) => `${o.type ?? 'order'} ${o.side ?? ''} ${o.clientId ?? o.id ?? ''}`.trim()).join(', ');
    if (refuseUnknown) {
      throw new Error(`${symbol} has unmanaged open order(s) on Binance (${description}). Cancel/reconcile them before starting the bot on this symbol.`);
    }
    if (setReconcileBlock(state, save, symbol, `unmanaged open order(s): ${description}`)) {
      await alert(cfg, `⚠️ ${symbol} မှာ Bot မထိန်းတဲ့ Open order တွေ့လို့ Trade အသစ် မဝင်တော့ပါ (${description})။ Binance မှာ စစ်ပါ။`);
    }
  } else {
    clearReconcileBlock(state, save, symbol);
  }

  const stale = [...inspection.staleBot, ...inspection.duplicates];
  if (stale.length && cancelStale) {
    try {
      await cancelExitRefs(cfg, ex, stale);
      log(`${symbol} cancelled ${stale.length} stale/duplicate bot protective order(s)`);
    } catch (e) {
      addOrphanExits(state, symbol, stale);
      save();
      throw e;
    }
  } else if (stale.length) {
    addOrphanExits(state, symbol, stale);
    save();
  }

  if (!pos) return inspection;

  let changed = false;
  for (const [key, ref] of Object.entries(inspection.refs)) {
    if (JSON.stringify(pos.exits?.[key]) !== JSON.stringify(ref)) changed = true;
  }
  if (changed) {
    pos.exits = { ...(pos.exits ?? {}), ...inspection.refs };
    if (inspection.refs.sl?.id) pos.stopOrderId = inspection.refs.sl.id;
    save();
  }

  if (inspection.missing.length) {
    if (!repair) {
      throw new Error(`${symbol} position is missing protective exit(s): ${inspection.missing.join(', ')}`);
    }
    const refs = await placeExits(cfg, ex, rules, pos, { only: inspection.missing });
    commitExitRefs(pos, refs);
    save();
    await alert(cfg, `🛡️ ${symbol} ပျောက်နေတဲ့ Protective exit (${inspection.missing.join(', ')}) ကို ပြန်တင်ပြီးပါပြီ။`);
    inspection.refs = { ...inspection.refs, ...refs };
    inspection.missing = [];
  }
  return inspection;
}

async function getSpotStopOrder(cfg, ex, pos, openOrders) {
  const open = openOrders.find((o) => String(o.orderId) === String(pos.exits?.sl?.id ?? pos.stopOrderId)
    || (pos.exits?.sl?.clientId && o.clientOrderId === pos.exits.sl.clientId));
  if (open) return open;
  const id = pos.exits?.sl?.id ?? pos.stopOrderId;
  if (id) {
    try { return await ex.spotOrder(cfg.symbol, id); }
    catch (e) { if (!isUnknownOrderError(e)) throw e; }
  }
  const clientId = pos.exits?.sl?.clientId;
  if (clientId && ex.spotOrderByClientId) {
    try { return await ex.spotOrderByClientId(cfg.symbol, clientId); }
    catch (e) { if (!isUnknownOrderError(e)) throw e; }
  }
  return null;
}

async function inspectAndRepairSpotProtection(cfg, ex, rules, state, save, {
  repair = true, cancelStale = true, refuseUnknown = false, account = null, openOrders = null,
} = {}) {
  const symbol = cfg.symbol;
  const pos = state.positions[symbol] ?? null;
  const [acct, orders] = await Promise.all([
    account ?? ex.spotAccount(),
    openOrders ?? ex.spotOpenOrders(symbol),
  ]);
  const balance = acct.balances?.find((b) => b.asset === rules.base) ?? { free: 0, locked: 0 };
  const inspection = inspectSpotProtection({ symbol, position: pos, balance, openOrders: orders, rules });

  if (inspection.unknown.length) {
    const description = inspection.unknown.map((o) => `${o.type} ${o.side} ${o.clientOrderId ?? o.orderId}`).join(', ');
    if (refuseUnknown) {
      throw new Error(`${symbol} has unmanaged open Spot order(s) on Binance (${description}). Cancel/reconcile them before starting the bot on this symbol.`);
    }
    if (setReconcileBlock(state, save, symbol, `unmanaged Spot open order(s): ${description}`)) {
      await alert(cfg, `⚠️ ${symbol} မှာ Bot မထိန်းတဲ့ Spot open order တွေ့လို့ Trade အသစ် မဝင်တော့ပါ (${description})။`);
    }
  } else if (!inspection.errors.length) {
    clearReconcileBlock(state, save, symbol);
  }

  if (inspection.staleBot.length && cancelStale) {
    await cancelExitRefs(cfg, ex, inspection.staleBot.map((o) => ({
      kind: 'order', id: o.orderId, clientId: o.clientOrderId, symbol,
    })));
    log(`${symbol} cancelled ${inspection.staleBot.length} stale bot Spot order(s)`);
  }

  if (inspection.errors.length) throw new Error(inspection.errors.join('; '));
  if (!pos) return { ...inspection, account: acct, openOrders: orders };

  if (inspection.stopOrder) {
    const ref = {
      kind: 'order', id: inspection.stopOrder.orderId, clientId: inspection.stopOrder.clientOrderId,
      symbol, type: 'STOP_LOSS_LIMIT', side: 'SELL', triggerPrice: Number(inspection.stopOrder.stopPrice),
      quantity: Number(inspection.stopOrder.origQty),
    };
    if (JSON.stringify(pos.exits?.sl) !== JSON.stringify(ref)) {
      pos.exits = { ...(pos.exits ?? {}), sl: ref };
      pos.stopOrderId = ref.id;
      save();
    }
    return { ...inspection, account: acct, openOrders: orders };
  }

  // The stop may already have filled and therefore no longer be an open order.
  const finalStop = await getSpotStopOrder(cfg, ex, pos, orders);
  if (finalStop && ['FILLED', 'PARTIALLY_FILLED', 'CANCELED', 'EXPIRED', 'REJECTED'].includes(finalStop.status)) {
    return { ...inspection, stopOrder: finalStop, missingStop: false, account: acct, openOrders: orders };
  }
  if (!repair) throw new Error(`${symbol} Spot position is missing its stop-loss order`);
  const refs = await placeExits(cfg, ex, rules, pos, { only: ['sl'] });
  commitExitRefs(pos, refs);
  save();
  await alert(cfg, `🛡️ ${symbol} ပျောက်နေတဲ့ Spot stop-loss ကို ပြန်တင်ပြီးပါပြီ။`);
  return { ...inspection, missingStop: false, account: acct, openOrders: orders };
}

// Read-only when configure/repair/cancelStale are false (the `check` command).
// Bot startup uses the repairing form and fails closed on anything ambiguous.
export async function preflightAccount(cfg, ex, rules, state, save = () => {}, {
  configure = true, repair = true, cancelStale = true,
} = {}) {
  const summary = { warnings: [], actions: [], symbols: {} };
  if (cfg.mode === 'paper') return summary;

  const restrictions = await ex.apiRestrictions();
  if (restrictions) {
    summary.warnings.push(...validateApiRestrictions(restrictions, {
      market: cfg.market, requireIpRestrict: cfg.requireIpRestrict !== false,
    }).warnings);
  } else {
    summary.warnings.push('API-key permissions cannot be verified on testnet; verify withdrawals/transfers are OFF and IP restriction is ON before live trading');
  }

  if (cfg.market === 'futures') {
    const accountInfo = await ex.accountInfo();
    if (accountInfo?.isPortfolioMarginRetailEnabled === true || accountInfo?.isPortfolioMarginRetailEnabled === 'true') {
      throw new Error('Portfolio Margin is enabled. This bot only supports standard USD-M Futures; use a standard Futures account/sub-account.');
    }
    const multi = await ex.futuresMultiAssetsMargin();
    if (multi?.multiAssetsMargin === true || multi?.multiAssetsMargin === 'true') {
      throw new Error('Multi-Assets Margin is enabled. This bot assumes Single-Asset Margin; disable Multi-Assets Mode before starting.');
    }

    const [mode, exchangePositions, configs] = await Promise.all([
      ex.futuresPositionMode(),
      ex.futuresPositions(),
      ex.futuresSymbolConfig(),
    ]);
    validateFuturesPositions({
      symbols: cfg.symbols,
      positions: state.positions,
      exchangePositions,
      rules,
      dualSidePosition: mode.dualSidePosition === true || mode.dualSidePosition === 'true',
    });

    // Repair/cancel protective orders first. A stale bot exit on a flat symbol
    // should not block margin/leverage configuration, and an open position
    // should be protected even if margin configuration then refuses startup.
    for (const symbol of cfg.symbols) {
      await inspectAndRepairFuturesProtection({ ...cfg, symbol }, ex, rules[symbol], state, save, {
        repair, cancelStale, refuseUnknown: true,
      });
    }

    const openOrderSymbols = new Set();
    for (const symbol of cfg.symbols) {
      const [openOrders, openAlgoOrders] = await Promise.all([
        ex.futuresOpenOrders(symbol), ex.futuresOpenAlgoOrders(symbol),
      ]);
      if (openOrders.length || openAlgoOrders.length) openOrderSymbols.add(symbol);
      summary.symbols[symbol] = { openOrders: openOrders.length, openAlgoOrders: openAlgoOrders.length };
    }

    const inspected = inspectSymbolConfigs({
      symbols: cfg.symbols,
      configs,
      marginType: cfg.marginType ?? 'isolated',
      leverage: cfg.leverage,
      positions: state.positions,
      openOrderSymbols,
    });
    if (inspected.errors.length) throw new Error(inspected.errors.join('\n'));
    summary.actions = inspected.actions;
    if (inspected.actions.length && configure) {
      for (const action of inspected.actions) {
        // Only flat symbols with no open orders reach this point.
        if (action.setMargin) await ex.setMarginType(action.symbol, cfg.marginType ?? 'isolated');
        if (action.setLeverage) await ex.setLeverage(action.symbol, cfg.leverage);
        log(`${action.symbol} configured ${String(cfg.marginType ?? 'isolated').toUpperCase()} margin, ${cfg.leverage}x leverage`);
      }
      const verified = inspectSymbolConfigs({
        symbols: cfg.symbols,
        configs: await ex.futuresSymbolConfig(),
        marginType: cfg.marginType ?? 'isolated',
        leverage: cfg.leverage,
        positions: state.positions,
        openOrderSymbols,
      });
      if (verified.errors.length || verified.actions.length) {
        throw new Error(`Binance did not confirm margin/leverage configuration for ${verified.actions.map((a) => a.symbol).join(', ') || cfg.symbols.join(', ')}`);
      }
    }

    return summary;
  }

  // Spot
  const account = await ex.spotAccount();
  const prices = Object.fromEntries(await Promise.all(cfg.symbols.map(async (s) => [s, await ex.price(s)])));
  const balanceOf = (asset) => {
    const b = account.balances?.find((x) => x.asset === asset);
    return b ? Number(b.free) + Number(b.locked) : 0;
  };
  const quoteAssets = new Set(cfg.symbols.map((s) => rules[s].quote));
  const equity = [...quoteAssets].reduce((sum, asset) => sum + balanceOf(asset), 0)
    + cfg.symbols.reduce((sum, s) => sum + balanceOf(rules[s].base) * prices[s], 0);
  summary.equity = equity;

  for (const symbol of cfg.symbols) {
    const openOrders = await ex.spotOpenOrders(symbol);
    const inspection = await inspectAndRepairSpotProtection({ ...cfg, symbol }, ex, rules[symbol], state, save, {
      repair, cancelStale, refuseUnknown: true, account, openOrders,
    });
    summary.symbols[symbol] = { openOrders: openOrders.length, baseBalance: inspection.balance.total };
    if (!state.positions[symbol] && !cfg.allowExistingSpotBalance) {
      const value = inspection.balance.total * prices[symbol];
      const material = Math.max(10, equity * 0.01);
      if (value > material) {
        throw new Error(
          `${symbol} already holds ${inspection.balance.total} ${rules[symbol].base} (~${value.toFixed(2)} ${rules[symbol].quote}) with no bot position. `
          + 'Spot balances are commingled, so the bot refuses to trade this symbol. Move the holding, add it to state manually, or set ALLOW_EXISTING_SPOT_BALANCE=true if you accept the accounting risk.',
        );
      }
    }
  }
  return summary;
}

// One account, several coins. Shared equity, shared daily kill switch,
// MAX_OPEN_POSITIONS and a shared notional cap across all coins.
export async function runBot(cfg) {
  if (cfg.mode === 'live' && !cfg.liveConfirm) {
    throw new Error('MODE=live needs LIVE_CONFIRM=YES in trading/.env. Run paper and testnet first.');
  }
  acquireLock(cfg);
  const recovered = recoverCommands();
  if (recovered.recovered.length) log(`recovered ${recovered.recovered.length} unacknowledged command(s) after restart`);
  if (recovered.expired.length) log(`discarded ${recovered.expired.length} expired command(s)`);
  if (recovered.invalid.length) log(`moved ${recovered.invalid.length} invalid command file(s) to failed`);

  const ex = new Binance(cfg);
  const rules = {};
  for (const s of cfg.symbols) rules[s] = await ex.symbolRules(s);

  const stateFile = path.join(STATE_DIR, `${cfg.mode}-${cfg.market}-portfolio.json`);
  const state = fs.existsSync(stateFile)
    ? JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    : { positions: {}, lastBarT: {}, day: {}, paperEquity: cfg.startBalance };
  state.positions ??= {};
  state.lastBarT ??= {};
  state.day ??= {};
  if (cfg.mode === 'paper' && !Number.isFinite(Number(state.paperEquity))) state.paperEquity = cfg.startBalance;
  for (const [symbol, pos] of Object.entries(state.positions)) validatePositionShape(symbol, pos, cfg.market);
  const save = () => writeJsonAtomic(stateFile, state);

  if (cfg.mode !== 'paper') {
    bindAccount(state, cfg.apiKey);
    save();
    if (state.pendingEntry) {
      throw new Error(`An entry order may have reached Binance (${state.pendingEntry.clientOrderId}). Do not clear this state blindly: inspect the order, position, and protective exits on Binance, reconcile them, then restart.`);
    }
    const orphan = Object.keys(state.positions).filter((s) => !cfg.symbols.includes(s));
    if (orphan.length) {
      throw new Error(`Saved ${orphan.join(', ')} position(s) are not in SYMBOLS. Refusing to start unmanaged; add the symbol(s) back or reconcile/close them first.`);
    }
    const preflight = await preflightAccount(cfg, ex, rules, state, save);
    for (const warning of preflight.warnings) {
      log(`preflight warning: ${warning}`);
      await alert(cfg, `⚠️ ${warning}`);
    }
  } else {
    const orphan = Object.keys(state.positions).filter((s) => !cfg.symbols.includes(s));
    if (orphan.length) await alert(cfg, `⚠️ Paper position ${orphan.join(', ')} က SYMBOLS ထဲ မပါလို့ Bot က မထိန်းပေးနိုင်ပါ။`);
  }

  await alert(cfg, startMm(cfg));

  let errors = 0;
  let netDown = 0;
  let netDownSince = 0;
  let stopping = false;
  const requestStop = () => {
    if (!stopping) log('Stopping after this tick (open positions keep their protective exits on the exchange).');
    stopping = true;
  };
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);

  const handleCommand = async (c) => {
    if (c.type === 'stop') {
      stopping = true;
      await alert(cfg, '⏸️ Bot ကို ခဏ ရပ်လိုက်ပါပြီ (Setting ပြောင်းဖို့ ဒါမှမဟုတ် ပိတ်ဖို့)။\nဖွင့်ထားတဲ့ Trade ရှိရင် Protective exit ဆက်ရှိနေပါတယ်။ ပြန်ဖွင့်ရင် "Bot စတင်" စာ ထပ်ရပါမယ်။');
      return { stop: true };
    }
    if (c.type === 'open') {
      if (state.positions[c.symbol]?.commandId === c.id) return { alreadyDone: true };
      await manualOpen(cfg, ex, rules, state, save, c);
      return {};
    }
    if (c.type === 'modify') {
      const pos = state.positions[c.symbol];
      if (!pos || pos.lastModifyCommandId === c.id) return { alreadyDone: true };
      await modifyPosition(cfg, ex, rules, state, save, c);
      return {};
    }
    if (c.type === 'close' || c.type === 'closeAll') {
      const list = c.type === 'closeAll' ? Object.keys(state.positions) : [c.symbol];
      const failures = [];
      for (const s of list) {
        if (!state.positions[s]) continue;
        await alert(cfg, `✋ ${s.replace('USDT', '')} Trade ကို ပိတ်ခိုင်းလို့ ပိတ်နေပါတယ်။`);
        try {
          await manualClose({ ...cfg, symbol: s }, ex, rules[s] ?? await ex.symbolRules(s), state, save);
        } catch (e) {
          failures.push(e);
        }
      }
      if (failures.length) throw failures[0];
      return {};
    }
    throw permanentError(`Unknown command type: ${c.type}`);
  };

  const runCommands = async () => {
    const results = await processCommands(handleCommand, {
      onFailure: async ({ cmd, status, error }) => {
        if (status === 'failed' || (cmd.attempts ?? 0) <= 1) {
          await alert(cfg, `⚠️ Command ${cmd.type}${cmd.symbol ? ` ${cmd.symbol}` : ''} ${status === 'failed' ? 'မအောင်မြင်ပါ' : 'ခဏပျက်လို့ ပြန်ကြိုးစားပါမယ်'}: ${error.message}`);
        }
      },
    });
    for (const { cmd, status } of results) {
      if (status === 'expired') {
        await alert(cfg, `⌛ Command ${cmd.type}${cmd.symbol ? ` ${cmd.symbol}` : ''} က သက်တမ်းကုန်သွားလို့ မလုပ်တော့ပါ။ လိုသေးရင် အသစ်ပြန်ပို့ပါ။`);
      }
    }
    return results;
  };

  while (!stopping) {
    let wait = cfg.pollSeconds * 1000;
    try {
      await runCommands();
      if (stopping) break;
      await tick(cfg, ex, rules, state, save);
      if (cfg.forexPaperEnabled) {
        try { await runForexPaperTick(cfg); }
        catch (e) { log(`FOREX tick failed: ${e.message}`); }
      }
      if (netDown) {
        await alert(cfg, `✅ Internet ပြန်ရပါပြီ (${Math.round((Date.now() - netDownSince) / 60000)} မိနစ် ပြတ်ခဲ့)။ Bot ပုံမှန် ပြန်အလုပ်လုပ်နေပါပြီ။`);
        netDown = 0;
      }
      errors = 0;
    } catch (e) {
      if (e.network) {
        if (!netDown) {
          netDownSince = Date.now();
          await alert(cfg, `📡 Internet / Binance နဲ့ ချိတ်မရ ဖြစ်နေတယ် (${e.message})။ ဆက်ကြိုးစားနေပါတယ်။ Protective exit တွေ Binance မှာ ရှိနေပါတယ်။`);
        }
        netDown++;
        wait = Math.min(300, 15 * 2 ** Math.min(netDown, 5)) * 1000;
        log(`network retry #${netDown} in ${wait / 1000}s`);
      } else {
        errors++;
        await alert(cfg, `❗ အမှား (${errors}/5): ${e.message}\n(၅ ခါ ဆက်တိုက် ဖြစ်ရင် Bot ရပ်ပါမယ်)`);
        if (errors >= 5) {
          await alert(cfg, '🛑 အမှား ၅ ခါ ဆက်တိုက် ဖြစ်လို့ Bot ရပ်လိုက်ပါပြီ။ Binance မှာ ဖွင့်ထားတဲ့ Trade နဲ့ Protective exit ရှိမရှိ စစ်ပါ။');
          process.exit(1);
        }
      }
    }
    state.heartbeat = Date.now();
    try { save(); } catch (e) { log(`state save failed: ${e.message}`); }
    await waitOrCommand(wait, () => stopping);
  }
  save();
  log('Bot stopped.');
}

// Sleep, but wake up early when a due command arrives.
async function waitOrCommand(ms, isStopping) {
  const end = Date.now() + ms;
  while (Date.now() < end && !isStopping()) {
    const now = Date.now();
    if (pendingCommands().some((c) => (c.nextAttemptAt ?? 0) <= now && (!c.expiresAt || c.expiresAt > now))) return;
    await sleep(1000);
  }
}

let aiModulePromise = null;
async function loadAiReview() {
  if (String(process.env.AI_REVIEW ?? 'on').toLowerCase() === 'off') return null;
  if (!(process.env.OPENROUTER_API_KEY ?? '').trim() && !(process.env.OPENAI_API_KEY ?? '').trim()) return null;
  aiModulePromise ??= import('./aireview.js').catch((e) => {
    log(`AI review unavailable (${e.message}); rules decide`);
    return null;
  });
  return aiModulePromise;
}

async function cleanupOrphanExits(cfg, ex, state, save) {
  let blocked = false;
  for (const [symbol, refs] of Object.entries(state.orphanExits ?? {})) {
    if (!refs?.length) {
      delete state.orphanExits[symbol];
      continue;
    }
    try {
      await cancelExitRefs({ ...cfg, symbol }, ex, refs);
      delete state.orphanExits[symbol];
      log(`${symbol} cancelled leftover protective order(s)`);
    } catch (e) {
      blocked = true;
      log(`${symbol} leftover protective order cleanup failed: ${e.message}`);
    }
  }
  if (state.orphanExits && !Object.keys(state.orphanExits).length) delete state.orphanExits;
  save();
  return blocked;
}

export async function tick(cfg, ex, rules, state, save) {
  const syms = cfg.symbols;
  const prices = Object.fromEntries(await Promise.all(syms.map(async (s) => [s, await ex.price(s)])));

  for (const s of syms) {
    if (state.positions[s]) await managePosition({ ...cfg, symbol: s }, ex, rules[s], state, save, prices[s]);
  }
  if (cfg.mode !== 'paper' && await cleanupOrphanExits(cfg, ex, state, save)) {
    log('new entries blocked until leftover protective orders are cancelled');
    return;
  }
  if (state.reconcileBlock) {
    log(`new entries blocked: ${state.reconcileBlock.reason}`);
    return;
  }
  if (state.pendingEntry) {
    log(`entry ${state.pendingEntry.clientOrderId} is unresolved; refusing new entries until exchange state is reconciled`);
    return;
  }

  const equity = cfg.mode === 'paper'
    ? state.paperEquity
    : await ex.equity(syms.map((s) => ({ rules: rules[s], price: prices[s] })));
  const gate = checkDay(state.day, cfg, equity, Date.now(), openRiskOf(cfg, state));
  if (gate.justHalted) await alert(cfg, `⛔ UTC တစ်ရက် ရှုံးနိုင်ခြေ ${cfg.dailyLossPct}% ပြည့်လို့ ရပ်ပါပြီ (${gate.reason})။ နောက် UTC နေ့အထိ Trade အသစ် မဝင်ပါ။`);

  for (const s of syms) {
    const c = { ...cfg, symbol: s };
    const candles = await ex.closedKlines(s, cfg.interval, 400);
    const last = candles.at(-1);
    if (!last || last.t === state.lastBarT[s]) continue;
    state.lastBarT[s] = last.t;
    const x = prepare(candles);
    const open = Object.keys(state.positions).length;
    log(`${s} bar ${new Date(last.t).toISOString()} close=${last.c} equity=${equity.toFixed(2)} open=${open}/${cfg.maxOpen}`
      + (state.positions[s] ? ' (in position)' : ''));

    const i = candles.length - 1;
    const sig = state.positions[s] ? null : signalAt(cfg.strategy, x, i, c);
    const fmt = fmtNum;
    const trend = last.c > x.ema200[i] ? 'above EMA200' : last.c < x.ema200[i] ? 'below EMA200' : 'at EMA200';
    const emaCross = x.ema20[i] > x.ema50[i] ? 'EMA20>EMA50' : x.ema20[i] < x.ema50[i] ? 'EMA20<EMA50' : 'EMA20=EMA50';
    log(`${s} analyze ${cfg.interval} ${cfg.strategy}: close=${last.c} ${trend} ${emaCross} RSI=${fmt(x.rsi[i], 1)} ADX=${fmt(x.adx[i], 1)} ATR=${fmt(x.atr[i], 4)} decision=${state.positions[s] ? 'manage position' : sig ? `signal ${sig.side} (${sig.reason})` : 'no signal, wait'}`);

    if (state.positions[s]?.exitChannel) {
      const pos = state.positions[s];
      pos.exitTrigger = channelTrigger(x, i, pos.side);
      const ex10 = channelExitAt(x, i, pos.side);
      if (ex10 && cfg.mode === 'paper') {
        // Stop already checked intrabar in managePosition (stop first);
        // channel exit fills at next candle open, approximated by current price.
        log(`${s} 10-candle exit trigger hit (close=${last.c} trigger=${ex10.trigger}); closing paper position`);
        await recordClose(c, state, save, { exit: prices[s], why: 'EXIT10' });
      } else save();
    }
    if (state.positions[s]?.trailAtr) await moveTrail(c, ex, rules[s], state, save, last, x.atr.at(-1));
    if (state.positions[s]) continue;
    const entryGate = checkDay(state.day, cfg, equity, Date.now(), openRiskOf(cfg, state));
    if (!entryGate.ok) { log(`${s} no new trades: ${entryGate.reason}`); continue; }
    if (readControl().paused) { log(`${s} paused from dashboard: no new trades`); continue; }
    if (sig && open >= cfg.maxOpen) {
      log(`${s} signal ${sig.side} skipped: ${open}/${cfg.maxOpen} positions open`);
      await skipAlert(c, sig, last, `Trade ${cfg.maxOpen} ခု ပြည့်နေလို့ (တစ်ခု ပိတ်ပြီးမှ ဝင်လို့ရမယ်)`, false);
      continue;
    }
    if (open >= cfg.maxOpen) continue;
    if (sig && cfg.faFilter) {
      const fng = await fngNow();
      const why = sentimentBlock(sig.side, fng);
      if (why) {
        log(`${s} signal ${sig.side} skipped: ${why}`);
        await skipAlert(c, sig, last, sig.side === 'short'
          ? `Fear & Greed ${fng} – လူတွေ အရမ်းကြောက်နေချိန်။ ဒီအချိန် ဈေး ရုတ်တရက် ပြန်တက်တတ်လို့ Short မဝင်ဘူး`
          : `Fear & Greed ${fng} – လူတွေ အရမ်းလောဘတက်နေချိန်။ ဒီအချိန် ဈေး ရုတ်တရက် ပြန်ကျတတ်လို့ Long မဝင်ဘူး`);
        continue;
      }
    }
    if (sig) {
      const aiModule = await loadAiReview();
      const ai = aiModule ? await aiModule.aiReview(c, s, sig, x, candles) : { take: true };
      if (!ai.take) {
        log(`${s} signal ${sig.side} skipped by AI (${ai.confidence}%): ${ai.why}`);
        await skipAlert(c, sig, last, `🤖 AI က ကျော်ခိုင်းတယ် (${ai.confidence}% သေချာ) – ${ai.why}\n(ဝင်ခဲ့ရင် ဘာဖြစ်မလဲ နောက်မှ စစ်ပြီး /ai မှာ ပြပါမယ်)`);
        continue;
      }
      await openPosition(c, ex, rules[s], state, save, prices[s], equity, sig);
    }
  }
  const aiModule = await loadAiReview();
  if (aiModule) await aiModule.resolveSkipped(ex, cfg.interval).catch(() => {});
}

export const SKIPPED_FILE = path.join(STATE_DIR, 'skipped-signals.json');
async function skipAlert(cfg, sig, last, whyText, button = true) {
  const s = cfg.symbol, coin = s.replace(/USDT$/, ''), L = sig.side === 'long';
  const entry = last.c, sl = +(entry - (L ? 1 : -1) * sig.stopDist).toPrecision(6);
  const id = `${coin}-${Math.round(last.t / 6e4)}`;
  let list = [];
  try { list = JSON.parse(fs.readFileSync(SKIPPED_FILE, 'utf8')); } catch { /* new file */ }
  list = [...list.filter((r) => r.id !== id), { id, symbol: s, side: sig.side, entry, sl, reason: sig.reason, t: Date.now() }].slice(-50);
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    writeJsonAtomic(SKIPPED_FILE, list);
  } catch (e) { log(`skipped-signals save failed ${e.message}`); }
  const tp = sig.exitTrigger ?? +(entry + (L ? 1 : -1) * Math.min(sig.tpDist, 3 * sig.stopDist)).toPrecision(6);
  const text = [
    `⏭️ ${sideIcon(sig.side)} ${coin} ${L ? 'Long' : 'Short'} Signal တွေ့ပေမယ့် မဝင်လိုက်ပါ`,
    '',
    signalSummaryMm({ status: 'WATCH', symbol: s, side: sig.side, entry, sl,
      tps: sig.exitTrigger != null ? [] : [[sig.trailAtr ? 'TP1 (modeled, trailing)' : 'TP1', tp]],
      exitTrigger: sig.exitTrigger ?? null, trailing: !!sig.trailAtr,
      reason: sig.reason, blocker: whyText,
      funding: cfg.market === 'futures' ? 'UNVERIFIED (signal skipped; funding not checked)' : 'NOT_APPLICABLE (spot)' }),
    ...(button ? ['', 'ဝင်ချင်ရင် အောက်က ခလုတ်ကို နှိပ်ပါ (၄ နာရီအတွင်း)။ နှိပ်ပြီးရင် Yes/No ထပ်မေးပါမယ်။'] : []),
  ].join('\n');
  if (!button) return alert(cfg, text);
  await alertButtons(cfg, text, [[{ text: `${sideIcon(sig.side)} ${coin} ${L ? 'Long' : 'Short'} ဝင်မယ်`, callback_data: `sk:${id}` }]]);
}

export async function recordClose(cfg, state, save, closed) {
  const s = cfg.symbol;
  const p = state.positions[s];
  if (!p) return null;
  let closing = p.closing;
  if (!closing) {
    const dir = p.side === 'long' ? 1 : -1;
    const qty = Number(closed.qty ?? p.originalQty ?? p.qty);
    const exit = Number(closed.exit);
    if (!(qty > 0) || !(exit > 0)) throw new Error(`Cannot record ${s} close with invalid qty/exit (${qty}/${exit})`);
    const pnl = (exit - p.entry) * qty * dir - (p.entry + exit) * qty * (cfg.feePct / 100);
    closing = {
      id: crypto.randomBytes(8).toString('hex'),
      exit,
      qty,
      why: closed.why ?? 'closed',
      closedT: closed.closedT ?? Date.now(),
      pnl,
      R: pnl / p.riskAmt,
      exitEstimated: closed.exitEstimated === true,
    };
    p.closing = closing;
    if (cfg.mode === 'paper') state.paperEquity += pnl;
    save(); // closing intent + paper equity are durable before journal/alerts
  }

  journal(cfg, { ...p, ...closing, closeId: closing.id });
  const snapshot = clone(p);
  delete state.positions[s];
  save();

  await alert(cfg, closeMm({
    mode: cfg.mode, symbol: s, side: snapshot.side, entry: snapshot.entry,
    exit: closing.exit, pnl: closing.pnl, why: closing.why, market: cfg.market,
    exitEstimated: closing.exitEstimated,
    sl: snapshot.sl, tp: snapshot.exitChannel ? null : snapshot.tp,
    exitTrigger: snapshot.exitChannel ? snapshot.exitTrigger : null,
  }));
  const dir = snapshot.side === 'long' ? 1 : -1;
  const pct = ((closing.exit - snapshot.entry) / snapshot.entry) * dir * 100;
  const estimatedPnl = cfg.mode !== 'paper' || closing.exitEstimated;
  const outcome = estimatedPnl ? 'ပိတ်ပြီ'
    : closing.pnl > 0 ? '✅ အမြတ်နဲ့ ပိတ်ပြီ' : closing.pnl < 0 ? '❌ အရှုံးနဲ့ ပိတ်ပြီ' : 'အရှုံးအမြတ် မရှိဘဲ ပိတ်ပြီ';
  const exitLabel = closing.exitEstimated ? 'ထွက်ဈေး (ခန့်မှန်း)' : 'ထွက်ဈေး';
  const pnlLabel = estimatedPnl ? 'P&L ခန့်မှန်းချက်' : 'P&L';
  const pnlPct = (closing.pnl / (snapshot.entry * closing.qty)) * 100;
  const fundingNote = cfg.mode !== 'paper' && cfg.market === 'futures' ? ' · Funding မပါ' : '';
  await groupSignal(cfg, `${outcome} – ${s.replace(/USDT$/, '')} ${sideMm(snapshot.side)}\n${whyMm(closing.why)}\n`
    + `ဝင်ဈေး ${priceStr(snapshot.entry)} → ${exitLabel} ${priceStr(closing.exit)}\n`
    + `ဈေးရွေ့လျားမှု ${pct >= 0 ? '+' : ''}${pct.toFixed(2)}% · ${pnlLabel} ${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(2)}%${fundingNote}`);
  return closing;
}

async function emergencyCloseAndRecord(cfg, ex, rules, state, save, why) {
  const pos = state.positions[cfg.symbol];
  if (!pos) return null;
  const result = await emergencyClose(cfg, ex, rules, pos, why, { state, save });
  return recordClose(cfg, state, save, { ...result, why: 'emergency' });
}

export async function managePosition(cfg, ex, rules, state, save, price) {
  const s = cfg.symbol;
  const p = state.positions[s];
  if (!p) return;
  if (p.closing) {
    await recordClose(cfg, state, save, p.closing);
    return;
  }
  const L = p.side === 'long';

  if (cfg.mode === 'paper') {
    let closed = null;
    if (L ? price <= p.sl : price >= p.sl) {
      closed = { exit: price, why: p.trailAtr && (L ? p.sl > p.entry : p.sl < p.entry) ? 'TRAIL' : 'SL' };
    } else if (!p.exitChannel && (L ? price >= p.tp : price <= p.tp)) closed = { exit: price, why: 'TP' };
    if (closed) await recordClose(cfg, state, save, closed);
    return;
  }

  if (cfg.market === 'futures') {
    const amt = await ex.positionAmt(s);
    if (Math.abs(amt) < rules.minQty) {
      const confirmed = await trackedFuturesClose(cfg, ex, p);
      // Position closed on Binance (SL/TP/manual/liquidation). Cancel only
      // tracked/bot-owned leftover exits; never cancel manual orders blindly.
      try {
        await cancelExitRefs(cfg, ex, trackedExitRefs(p));
      } catch (e) {
        addOrphanExits(state, s, trackedExitRefs(p));
        save();
        log(`${s} tracked exit cleanup deferred: ${e.message}`);
      }
      const inspection = await inspectAndRepairFuturesProtection(cfg, ex, rules, state, save, {
        repair: false, cancelStale: true, refuseUnknown: false, positionOverride: null,
      }).catch((e) => {
        addOrphanExits(state, s, trackedExitRefs(p));
        save();
        log(`${s} leftover exit cleanup deferred: ${e.message}`);
        return null;
      });
      if (inspection?.unknown?.length) {
        setReconcileBlock(state, save, s, 'unmanaged open order(s) remain after position closed');
      }
      await recordClose(cfg, state, save, confirmed ?? { exit: price, why: 'closed on exchange', exitEstimated: true });
      return;
    }

    const expectedSide = amt > 0 ? 'long' : 'short';
    const tolerance = Math.max(rules.stepSize * 1.01, Math.abs(amt) * 1e-8, 1e-12);
    if (p.side !== expectedSide || Math.abs(Math.abs(amt) - p.qty) > tolerance) {
      const reason = `${s} Futures position mismatch: state ${p.side} ${p.qty}, Binance ${expectedSide} ${Math.abs(amt)}`;
      if (setReconcileBlock(state, save, s, reason)) {
        await alert(cfg, `⚠️ ${reason}။ Trade အသစ် မဝင်ဘဲ စောင့်နေပါတယ်။ Binance မှာ ကိုယ်တိုင် စစ်ပြီး State ကို Reconcile လုပ်ပါ။`);
      }
      return;
    }

    try {
      await inspectAndRepairFuturesProtection(cfg, ex, rules, state, save, {
        repair: true, cancelStale: true, refuseUnknown: false,
      });
    } catch (e) {
      if (e.network) throw e;
      p.protectionError = { message: e.message, at: Date.now() };
      save();
      await alert(cfg, `🚨 ${s} Protective exit ပြန်တင်လို့ မရပါ (${e.message})။ Position ကို Emergency close လုပ်နေပါတယ်။`);
      await emergencyCloseAndRecord(cfg, ex, rules, state, save, `protective exit repair failed: ${e.message}`);
    }
    return;
  }

  // Real Spot
  let inspection;
  try {
    inspection = await inspectAndRepairSpotProtection(cfg, ex, rules, state, save, {
      repair: false, cancelStale: true, refuseUnknown: false,
    });
  } catch (e) {
    if (e.network) throw e;
    if (setReconcileBlock(state, save, s, e.message)) {
      await alert(cfg, `⚠️ ${s} Spot reconciliation ပြဿနာ: ${e.message}`);
    }
    return;
  }

  const stop = inspection.stopOrder;
  if (!stop) {
    try {
      await inspectAndRepairSpotProtection(cfg, ex, rules, state, save, {
        repair: true, cancelStale: true, refuseUnknown: false,
      });
    } catch (e) {
      if (e.network) throw e;
      p.protectionError = { message: e.message, at: Date.now() };
      save();
      await alert(cfg, `🚨 ${s} Spot stop-loss ပြန်တင်လို့ မရပါ (${e.message})။ Emergency sell လုပ်နေပါတယ်။`);
      await emergencyCloseAndRecord(cfg, ex, rules, state, save, `Spot stop-loss repair failed: ${e.message}`);
    }
    return;
  }

  const executed = Number(stop.executedQty ?? 0);
  const quote = Number(stop.cummulativeQuoteQty ?? 0);
  if (stop.status === 'FILLED') {
    await recordClose(cfg, state, save, {
      exit: executed > 0 ? quote / executed : price,
      qty: Math.max(executed, p.originalQty ?? p.qty),
      why: 'SL',
    });
    return;
  }

  if (stop.status === 'PARTIALLY_FILLED') {
    const remaining = floorTo(Number(stop.origQty) - executed, rules.stepSize);
    if (!(remaining >= rules.minQty) || remaining * price < rules.minNotional) {
      const result = await closeSpotPosition(cfg, ex, rules, state, save, 'SL (partial fill)');
      await recordClose(cfg, state, save, result);
      return;
    }
    if (Math.abs(p.qty - remaining) > rules.stepSize / 2 || p.partialExit?.qty !== executed) {
      p.originalQty ??= p.qty;
      p.qty = remaining;
      p.partialExit = { qty: executed, quote };
      save();
      await alert(cfg, `⚠️ ${s} Spot stop-loss တစ်စိတ်တစ်ပိုင်း Fill ဖြစ်သွားပါပြီ။ ကျန် ${remaining} ကို Stop-loss နဲ့ ဆက်ထိန်းထားပါတယ်။`);
    }
    if (price >= p.tp) {
      const result = await closeSpotPosition(cfg, ex, rules, state, save, 'TP');
      await recordClose(cfg, state, save, result);
    }
    return;
  }

  if (['CANCELED', 'EXPIRED', 'REJECTED'].includes(stop.status)) {
    const remaining = floorTo(p.qty - executed, rules.stepSize);
    await alert(cfg, `⚠️ ${s} Spot stop order က ${stop.status} ဖြစ်နေပါတယ်။ ကျန်ပမာဏကို ပြန်ကာကွယ်နေပါတယ်။`);
    if (!(remaining >= rules.minQty) || remaining * price < rules.minNotional) {
      await recordClose(cfg, state, save, {
        exit: executed > 0 ? quote / executed : price,
        qty: p.originalQty ?? p.qty,
        why: 'stop missing',
        exitEstimated: executed === 0,
      });
      return;
    }
    p.originalQty ??= p.qty;
    p.qty = remaining;
    if (executed > 0) p.partialExit = { qty: executed, quote };
    delete p.exits?.sl;
    delete p.stopOrderId;
    save();
    try {
      const refs = await placeExits(cfg, ex, rules, p, { only: ['sl'], version: (p.exitVersion ?? 0) + 1 });
      commitExitRefs(p, refs, (p.exitVersion ?? 0) + 1);
      save();
    } catch (e) {
      if (e.network) throw e;
      p.protectionError = { message: e.message, at: Date.now() };
      save();
      await emergencyCloseAndRecord(cfg, ex, rules, state, save, `Spot stop-loss replacement failed: ${e.message}`);
    }
    return;
  }

  if (['NEW', 'PENDING_NEW'].includes(stop.status) && price >= p.tp) {
    const result = await closeSpotPosition(cfg, ex, rules, state, save, 'TP');
    await recordClose(cfg, state, save, result);
  }
}

// Cancel the tracked Spot stop, account for any partial fill, then sell only
// the remaining quantity. If the market sell fails, restore a stop first.
async function closeSpotPosition(cfg, ex, rules, state, save, why) {
  const s = cfg.symbol;
  const p = state.positions[s];
  if (!p) throw permanentError(`No open Spot position for ${s}`);
  const price = await ex.price(s);
  let stop = null;
  const ref = p.exits?.sl ?? (p.stopOrderId ? { kind: 'order', id: p.stopOrderId, symbol: s } : null);
  if (ref) {
    try { await cancelExitRef(cfg, ex, ref); }
    catch (e) {
      // If cancellation is unconfirmed, the stop may still protect the coin.
      // Do not market-sell into an unknown locked balance.
      throw e;
    }
    stop = await getSpotStopOrder(cfg, ex, p, []).catch(() => null);
  }
  const stopExecuted = Number(stop?.executedQty ?? 0);
  const stopQuote = Number(stop?.cummulativeQuoteQty ?? 0);
  const priorPartialQty = Number(p.partialExit?.qty ?? 0);
  const priorPartialQuote = Number(p.partialExit?.quote ?? 0);
  // stopExecuted includes any earlier partial fill of this same stop order.
  const alreadySold = Math.max(stopExecuted, priorPartialQty);
  const alreadyQuote = stopExecuted >= priorPartialQty ? stopQuote : priorPartialQuote;
  const remaining = floorTo(p.qty - Math.max(0, stopExecuted - priorPartialQty), rules.stepSize);

  if (!(remaining >= rules.minQty) || remaining * price < rules.minNotional) {
    return {
      exit: alreadySold > 0 ? alreadyQuote / alreadySold : price,
      qty: p.originalQty ?? p.qty,
      why,
      exitEstimated: alreadySold === 0,
    };
  }

  let market;
  try {
    market = await ex.marketOrder(s, 'SELL', remaining);
  } catch (e) {
    // Restore protection before surfacing the failure to the command retry loop.
    try {
      const restorePos = { ...p, qty: remaining };
      const refs = await placeExits(cfg, ex, rules, restorePos, {
        only: ['sl'], version: (p.exitVersion ?? 0) + 1,
      });
      p.qty = remaining;
      if (alreadySold > 0) p.partialExit = { qty: alreadySold, quote: alreadyQuote };
      commitExitRefs(p, refs, (p.exitVersion ?? 0) + 1);
      save();
    } catch (restoreError) {
      p.protectionError = { message: restoreError.message, at: Date.now() };
      save();
      e.message += `; restoring Spot stop-loss also failed: ${restoreError.message}`;
    }
    throw e;
  }
  const marketExecuted = Number(market.executedQty ?? 0);
  const marketQuote = Number(market.cummulativeQuoteQty ?? 0);
  if (!(marketExecuted > 0)) throw new Error(`${s} Spot market sell returned no confirmed fill`);
  const totalQty = alreadySold + marketExecuted;
  return {
    exit: (alreadyQuote + marketQuote) / totalQty,
    qty: p.originalQty ?? totalQty,
    why,
  };
}

export async function manualClose(cfg, ex, rules, state, save) {
  const s = cfg.symbol;
  const p = state.positions[s];
  if (!p) return null;
  if (cfg.mode === 'paper') {
    return recordClose(cfg, state, save, { exit: await ex.price(s), why: 'manual' });
  }
  if (cfg.market === 'spot') {
    const result = await closeSpotPosition(cfg, ex, rules, state, save, 'manual');
    return recordClose(cfg, state, save, result);
  }

  const price = await ex.price(s);
  const oldRefs = trackedExitRefs(p);
  await cancelExitRefs(cfg, ex, oldRefs);
  let amt = await ex.positionAmt(s);
  if (Math.abs(amt) < rules.minQty) {
    const confirmed = await trackedFuturesClose(cfg, ex, p);
    return recordClose(cfg, state, save, confirmed ?? { exit: price, why: 'closed on exchange', exitEstimated: true });
  }
  let confirmed = null;
  try {
    const result = await ex.marketOrder(s, amt > 0 ? 'SELL' : 'BUY', Math.abs(amt), { reduceOnly: true });
    confirmed = confirmedFuturesClose(result, s, p);
    if (confirmed) confirmed.why = 'manual';
    amt = await ex.positionAmt(s);
    if (Math.abs(amt) >= rules.minQty) throw new Error(`${s} Futures position is still open (${amt}) after market close`);
  } catch (e) {
    // If the close did not confirm and the position is still there, restore
    // protection before the command is retried.
    const stillOpen = await ex.positionAmt(s).catch(() => null);
    if (stillOpen !== null && Math.abs(stillOpen) >= rules.minQty) {
      try {
        const version = (p.exitVersion ?? 0) + 1;
        const refs = await placeExits(cfg, ex, rules, p, { version });
        commitExitRefs(p, refs, version);
        save();
      } catch (restoreError) {
        p.protectionError = { message: restoreError.message, at: Date.now() };
        save();
        e.message += `; restoring protective exits also failed: ${restoreError.message}`;
      }
    } else if (stillOpen !== null && Math.abs(stillOpen) < rules.minQty) {
      confirmed ??= await trackedFuturesClose(cfg, ex, p);
      return recordClose(cfg, state, save, confirmed ?? { exit: price, why: 'closed on exchange', exitEstimated: true });
    }
    throw e;
  }
  return recordClose(cfg, state, save, { exit: price, exitEstimated: !confirmed, ...confirmed, why: 'manual' });
}

// Never sit in a position without a stop: close the actual exchange position.
export async function emergencyClose(cfg, ex, rules, pos, why, { state = null, save = () => {} } = {}) {
  const s = cfg.symbol;
  await alert(cfg, `${s}: ${why}. Closing the position now.`);
  if (cfg.market === 'spot') {
    // closeSpotPosition cancels the tracked stop, handles partial fills, and
    // restores a stop if the emergency market sell itself fails.
    return closeSpotPosition(cfg, ex, rules, state ?? { positions: { [s]: pos } }, save, 'emergency');
  }

  let cancelError = null;
  try { await cancelExitRefs(cfg, ex, trackedExitRefs(pos)); }
  catch (e) { cancelError = e; }

  let amt = await ex.positionAmt(s);
  const price = await ex.price(s);
  let confirmed = null;
  if (Math.abs(amt) >= rules.minQty) {
    const result = await ex.marketOrder(s, amt > 0 ? 'SELL' : 'BUY', Math.abs(amt), { reduceOnly: true });
    confirmed = confirmedFuturesClose(result, s, pos);
    amt = await ex.positionAmt(s);
    if (Math.abs(amt) >= rules.minQty) {
      throw new Error(`Emergency close did not flatten ${s}; residual Futures position ${amt} remains. Reconcile it on Binance.`);
    }
  }
  if (cancelError) {
    // Position is flat; try once more to remove leftover exits. Failure is
    // surfaced so the caller can park them in orphanExits and block entries.
    await cancelExitRefs(cfg, ex, trackedExitRefs(pos));
  }
  confirmed ??= await trackedFuturesClose(cfg, ex, pos);
  return { exit: price, exitEstimated: !confirmed, ...confirmed, why: 'emergency' };
}

export async function openPosition(cfg, ex, rules, state, save, price, equity, sig) {
  const s = cfg.symbol;
  const L = sig.side === 'long';
  const used = Object.values(state.positions).reduce((a, p) => a + p.qty * p.entry, 0);
  const room = maxNotional(cfg, equity) - used;
  if (room <= 0) {
    log(`${s} signal ${sig.side} skipped: no margin/cash room left`);
    return { opened: false, reason: 'no margin/cash room left' };
  }

  const openRisk = openRiskOf(cfg, state);
  if (!Number.isFinite(openRisk)) {
    log(`${s} signal ${sig.side} skipped: existing open risk cannot be verified (fail closed)`);
    return { opened: false, reason: 'existing open risk unverifiable' };
  }
  const riskPct = cfg.strategy === 'breakout4h' ? Math.min(cfg.riskPct, 0.5) : cfg.riskPct;
  const budget = candidateRiskBudget({ equity, riskPct, openRisk, day: state.day, dailyLossPct: cfg.dailyLossPct });
  if (!(budget > 0)) {
    log(`${s} signal ${sig.side} skipped: risk budget exhausted (total open/daily cap)`);
    return { opened: false, reason: 'risk budget exhausted (total open 2% / UTC daily 2%)' };
  }
  const plannedSl = price - (L ? 1 : -1) * sig.stopDist;
  let qty = sizeForRisk({ riskAmt: budget, entry: price, stop: plannedSl, ...costOpts(cfg), maxNotional: room, qtyStep: rules.stepSize });
  qty = floorTo(qty, rules.stepSize);
  if (qty < rules.minQty || qty * price < rules.minNotional) {
    log(`${s} signal ${sig.side} skipped: size ${qty} too small (minQty ${rules.minQty}, minNotional ${rules.minNotional}). Add funds or use fewer coins.`);
    return { opened: false, reason: 'position size below Binance minimum' };
  }

  let entry = price;
  let pos;
  const entryT = Date.now();
  if (cfg.mode === 'paper') {
    pos = { side: sig.side, qty, entry };
  } else {
    const clientOrderId = `zb${Date.now().toString(36)}${crypto.randomBytes(6).toString('hex')}`;
    const plannedPos = { entryT, exitVersion: 0 };
    state.pendingEntry = {
      clientOrderId,
      symbol: s,
      side: sig.side,
      quantity: qty,
      requestedAt: entryT,
      exitClientIds: {
        sl: exitClientId(s, plannedPos, 'sl', 0),
        ...(sig.trailAtr || sig.exitChannel ? {} : { tp: exitClientId(s, plannedPos, 'tp', 0) }),
      },
    };
    save();
    let r;
    try {
      r = await ex.marketOrder(s, L ? 'BUY' : 'SELL', qty, { clientOrderId });
    } catch (e) {
      // A transport/server error may happen after Binance accepted the request.
      // Keep the intent and block new entries until it is reconciled.
      if (!e.network) { delete state.pendingEntry; save(); }
      throw e;
    }
    const filled = Number(r.executedQty);
    if (!(filled > 0) || !Number.isFinite(filled)) {
      if (['FILLED', 'EXPIRED', 'CANCELED', 'REJECTED'].includes(r.status)) { delete state.pendingEntry; save(); }
      throw new Error(`Binance returned no confirmed fill for ${clientOrderId}; refusing to assume an open position.`);
    }
    if (cfg.market === 'futures') {
      entry = Number(r.avgPrice);
      if (!(entry > 0) || !Number.isFinite(entry)) {
        throw new Error(`Binance reported a fill for ${clientOrderId} without a valid average price; intent retained for manual reconciliation.`);
      }
      pos = { side: sig.side, qty: filled, entry };
    } else {
      entry = Number(r.cummulativeQuoteQty) / filled;
      if (!(entry > 0) || !Number.isFinite(entry)) {
        throw new Error(`Binance reported a fill for ${clientOrderId} without a valid average price; intent retained for manual reconciliation.`);
      }
      const feeInBase = (r.fills ?? [])
        .filter((f) => f.commissionAsset === rules.base)
        .reduce((a, f) => a + Number(f.commission), 0);
      const netQty = floorTo(filled - feeInBase, rules.stepSize);
      if (!(netQty > 0)) {
        throw new Error(`Binance reported a spot fill for ${clientOrderId} but the net base quantity is invalid; intent retained for manual reconciliation.`);
      }
      pos = { side: 'long', qty: netQty, entry };
    }
  }

  const dir = L ? 1 : -1;
  pos.sl = roundTo(entry - dir * sig.stopDist, rules.tickSize);
  pos.tp = roundTo(entry + dir * sig.tpDist, rules.tickSize);
  pos.riskAmt = pos.qty * modeledLossPerUnit({ entry, stop: pos.sl, ...costOpts(cfg) });
  pos.entryT = entryT;
  pos.reason = sig.reason;
  pos.exitVersion = 0;
  if (sig.commandId) pos.commandId = sig.commandId;
  if (sig.trailAtr) { pos.trailAtr = sig.trailAtr; pos.best = entry; }
  if (sig.exitChannel) { pos.exitChannel = sig.exitChannel; pos.exitTrigger = sig.exitTrigger ?? null; }
  validatePositionShape(s, pos, cfg.market);

  state.positions[s] = pos;
  state.day.trades = (state.day.trades ?? 0) + 1;
  save();

  if (cfg.mode !== 'paper') {
    try {
      const refs = await placeExits(cfg, ex, rules, pos, { version: 0 });
      commitExitRefs(pos, refs, 0);
    } catch (e) {
      if (e.placedExits?.length) addOrphanExits(state, s, e.placedExits);
      try {
        const result = await emergencyClose(cfg, ex, rules, pos, `Could not place stop-loss (${e.message})`, { state, save });
        await recordClose(cfg, state, save, { ...result, why: 'emergency' });
        delete state.pendingEntry;
        save();
        await alert(cfg, `${s}: emergency close confirmed after exit placement failed. No open bot position remains.`);
        return { opened: false, emergencyClosed: true, reason: e.message };
      } catch (closeError) {
        pos.protectionError = { message: closeError.message, at: Date.now() };
        save();
        throw new Error(`CRITICAL: ${s} entry ${state.pendingEntry?.clientOrderId ?? 'filled'} is still tracked but could not confirm protection or emergency close. Check Binance immediately. Exit error: ${e.message}; close error: ${closeError.message}`);
      }
    }
    delete state.pendingEntry;
  }
  save();

  const png = await signalChart(cfg, rules, pos);
  const tps = signalTargets(pos, rules?.tickSize);
  const funding = cfg.market === 'futures' && ex.fundingNow ? await ex.fundingNow(s).catch(() => null) : null;
  await alertPhoto(cfg, png, openMm({
    mode: cfg.mode, symbol: s, side: pos.side, entry, sl: pos.sl, tps,
    trailing: !!pos.trailAtr, qty: pos.qty, riskAmt: pos.riskAmt,
    riskPct: cfg.riskPct, reason: sig.reason,
    exitTrigger: pos.exitChannel ? pos.exitTrigger : null,
    funding: cfg.market !== 'futures' ? 'NOT_APPLICABLE (spot)'
      : funding ? `${(funding.rate * 100).toFixed(4)}% / 8h (${funding.source})` : 'UNVERIFIED (funding endpoint unavailable)',
  }));
  await channelSignal(cfg, rules, pos, sig.reason, png);
  return { opened: true, position: pos };
}

async function signalChart(cfg, rules, pos) {
  try {
    const { chartPng } = await import('./chartimg.js');
    return (await chartPng(cfg, cfg.symbol, {
      side: pos.side, entry: pos.entry, sl: pos.sl, tps: signalTargets(pos, rules?.tickSize),
    })).png;
  } catch (e) {
    log(`${cfg.symbol} signal chart failed: ${e.message}`);
    return null;
  }
}

export function signalTargets(pos, tick = 0) {
  const dir = pos.side === 'long' ? 1 : -1, R = Math.abs(pos.entry - pos.sl);
  const rnd = (v) => (tick ? roundTo(v, tick) : +v.toPrecision(6));
  if (pos.exitChannel) return [['10-candle exit trigger', rnd(pos.exitTrigger ?? pos.tp)]];
  if (!pos.trailAtr) return [['TP', pos.tp]];
  return [['TP1', rnd(pos.entry + dir * 1.5 * R)], ['TP2', rnd(pos.entry + dir * 3 * R)], ['TP3', rnd(pos.entry + dir * 5 * R)]];
}

export async function channelSignal(cfg, rules, pos, reason, png = null) {
  if (!cfg.telegramGroupId || !cfg.groupShare.includes('trades')) return;
  const s = cfg.symbol, coin = s.replace(/USDT$/, '');
  const tps = signalTargets(pos, rules?.tickSize);
  const pct = (v) => `${(((v - pos.entry) / pos.entry) * 100).toFixed(2)}%`;
  const text = `${sideIcon(pos.side)} ${coin}/USDT ${sideMm(pos.side)}\n\n`
    + `📍 ဝင်ဈေး (Entry): ${priceStr(pos.entry)}\n🛑 ရှုံးရင်ထွက်ဈေး (Stop-loss): ${priceStr(pos.sl)} (${pct(pos.sl)})\n`
    + tps.map(([l, v]) => `🎯 အမြတ်ယူဈေး ${l.replace('TP', '') || ''} (${l}): ${priceStr(v)} (${pct(v)})`).join('\n')
    + (pos.trailAtr ? '\n\n💡 ဘယ်လိုလုပ်ရမလဲ: အမြတ်ယူဈေး 1 ရောက်ရင် တစ်ဝက် ရောင်းပြီး Stop-loss ကို ဝင်ဈေးဆီ ရွှေ့ထားပါ (ဒါဆို ကျန်တာ မရှုံးတော့ဘူး)။' : '')
    + `\n\n❓ ဘာကြောင့်: ${reasonMm(reason)}`;
  png = png ?? await signalChart(cfg, rules, pos);
  const tag = cfg.mode === 'live' ? '' : '🧪 Paper (စမ်းသပ်) · ';
  if (png && await groupPhoto(cfg, png, `${tag}${text}\n\n⚠️ ငွေရေးကြေးရေး အကြံပြုချက် မဟုတ်ပါ။ ဆုံးရှုံးခံနိုင်တဲ့ ငွေနဲ့ပဲ ကိုယ်တိုင် ဆုံးဖြတ်ပါ။`)) return;
  await groupSignal(cfg, text);
}

// Owner asked (Telegram agent / dashboard) to open a position now at market.
export async function manualOpen(cfg, ex, rules, state, save, c) {
  const s = c.symbol;
  if (state.pendingEntry) {
    throw permanentError(`Another exchange entry is unresolved (${state.pendingEntry.clientOrderId}); inspect and reconcile Binance before opening more positions.`);
  }
  if (!cfg.symbols.includes(s)) throw permanentError(`${s} is not in SYMBOLS`);
  if (state.positions[s]) {
    if (state.positions[s].commandId === c.id) return { opened: true, alreadyDone: true };
    throw permanentError(`${s} already has a position`);
  }
  if (c.side === 'short' && !cfg.allowShort) throw permanentError('Spot cannot short');
  if (!['long', 'short'].includes(c.side)) throw permanentError('side must be long or short');
  if (Object.keys(state.positions).length >= cfg.maxOpen) {
    throw permanentError(`MAX_OPEN_POSITIONS (${cfg.maxOpen}) reached`);
  }
  const price = await ex.price(s);
  const x = prepare(await ex.closedKlines(s, cfg.interval, 400));
  const atr = x.atr.at(-1);
  if (!(atr > 0) || !Number.isFinite(atr)) throw permanentError(`ATR is unavailable for ${s}`);
  const L = c.side === 'long';
  const sl = Number(c.sl) > 0 ? Number(c.sl) : price - (L ? 1 : -1) * 1.5 * atr;
  if (L ? sl >= price : sl <= price) throw permanentError(`SL ${sl} must be ${L ? 'below' : 'above'} the price ${price}`);
  const tp = Number(c.tp) > 0 ? Number(c.tp) : null;
  if (tp && (L ? tp <= price : tp >= price)) throw permanentError(`TP ${tp} must be ${L ? 'above' : 'below'} the price ${price}`);
  const sig = {
    side: c.side,
    stopDist: Math.abs(price - sl),
    tpDist: tp ? Math.abs(tp - price) : 100 * atr,
    ...(tp ? {} : { trailAtr: cfg.trend?.trailAtr ?? 3 }),
    reason: `Manual ${c.side} (owner)`,
    commandId: c.id,
  };
  const equity = cfg.mode === 'paper'
    ? state.paperEquity
    : await ex.equity(await Promise.all(cfg.symbols.map(async (q) => ({ rules: rules[q], price: await ex.price(q) }))));
  state.day ??= {};
  const gate = checkDay(state.day, cfg, equity, Date.now());
  if (!gate.ok) throw permanentError(`Manual entry blocked by daily risk controls: ${gate.reason}`);
  await alert(cfg, signalSummaryMm({ status: 'WATCH', symbol: s, side: c.side, entry: price, sl,
    tps: tp ? [['TP1', tp]] : [['TP1 (modeled, trailing)', price + (L ? 1 : -1) * 1.5 * Math.abs(price - sl)]],
    trailing: !tp, reason: 'Manual request (owner)', blocker: 'owner confirmation / risk budget check pending',
    funding: cfg.market === 'futures' ? 'UNVERIFIED at request time' : 'NOT_APPLICABLE (spot)' }));
  const result = await openPosition({ ...cfg, symbol: s }, ex, rules[s], state, save, price, equity, sig);
  if (!result.opened && !result.emergencyClosed) throw permanentError(`Manual ${c.side} ${s} was not opened: ${result.reason}`);
  return result;
}

// Futures replacement places the new exits before cancelling the old ones, so
// the position is never deliberately left unprotected. Spot cannot do that
// because the old stop locks the same coins; it restores/emergency-sells on
// failure instead. State is committed only after Binance accepts the change.
async function replacePositionExits(cfg, ex, rules, state, save, nextPos, { commandId = null } = {}) {
  const s = cfg.symbol;
  const current = state.positions[s];
  const version = (current.exitVersion ?? 0) + 1;
  nextPos.exitVersion = version;
  if (commandId) nextPos.lastModifyCommandId = commandId;

  if (cfg.mode === 'paper') {
    state.positions[s] = nextPos;
    save();
    return nextPos;
  }

  if (cfg.market === 'futures') {
    const refs = await placeExits(cfg, ex, rules, nextPos, { version });
    commitExitRefs(nextPos, refs, version);
    const oldRefs = trackedExitRefs(current);
    state.positions[s] = nextPos;
    save();
    try {
      await cancelExitRefs(cfg, ex, oldRefs);
    } catch (e) {
      addOrphanExits(state, s, oldRefs);
      save();
      await alert(cfg, `⚠️ ${s} Protective exit အသစ် တင်ပြီးပေမယ့် အဟောင်းကို Cancel လုပ်လို့ မရသေးပါ။ Trade အသစ် မဝင်ဘဲ ဆက်စစ်နေပါတယ်။`);
    }
    return nextPos;
  }

  // Spot: only the stop is an exchange order. TP/trailing changes are local.
  if (nextPos.sl === current.sl) {
    nextPos.exits = current.exits;
    nextPos.stopOrderId = current.stopOrderId;
    state.positions[s] = nextPos;
    save();
    return nextPos;
  }

  const oldRef = current.exits?.sl ?? (current.stopOrderId ? { kind: 'order', id: current.stopOrderId, symbol: s } : null);
  if (oldRef) await cancelExitRef(cfg, ex, oldRef);
  const finalStop = oldRef ? await getSpotStopOrder(cfg, ex, current, []).catch(() => null) : null;
  const executed = Number(finalStop?.executedQty ?? 0);
  const quote = Number(finalStop?.cummulativeQuoteQty ?? 0);
  const priorPartialQty = Number(current.partialExit?.qty ?? 0);
  const remaining = floorTo(current.qty - Math.max(0, executed - priorPartialQty), rules.stepSize);
  if (!(remaining >= rules.minQty) || remaining * nextPos.entry < rules.minNotional) {
    await recordClose(cfg, state, save, {
      exit: executed > 0 ? quote / executed : nextPos.entry,
      qty: current.originalQty ?? current.qty,
      why: 'SL (partial fill)',
      exitEstimated: executed === 0,
    });
    return null;
  }
  nextPos.originalQty ??= current.originalQty ?? current.qty;
  nextPos.qty = remaining;
  if (executed > 0) nextPos.partialExit = { qty: Math.max(executed, priorPartialQty), quote };

  try {
    const refs = await placeExits(cfg, ex, rules, nextPos, { only: ['sl'], version });
    commitExitRefs(nextPos, refs, version);
    state.positions[s] = nextPos;
    save();
    return nextPos;
  } catch (e) {
    // Restore the old stop on the remaining quantity.
    try {
      const restorePos = { ...current, qty: remaining };
      const refs = await placeExits(cfg, ex, rules, restorePos, { only: ['sl'], version });
      current.qty = remaining;
      if (executed > 0) current.partialExit = { qty: Math.max(executed, priorPartialQty), quote };
      commitExitRefs(current, refs, version);
      save();
    } catch (restoreError) {
      current.qty = remaining;
      current.protectionError = { message: restoreError.message, at: Date.now() };
      save();
      await emergencyCloseAndRecord(cfg, ex, rules, state, save, `Spot stop-loss replacement failed: ${e.message}; restore failed: ${restoreError.message}`);
      return null;
    }
    throw e;
  }
}

export async function modifyPosition(cfg, ex, rules, state, save, c) {
  const s = c.symbol;
  const current = state.positions[s];
  if (!current) return null;
  if (current.lastModifyCommandId === c.id) return current;
  const price = await ex.price(s);
  const r = rules[s];
  const L = current.side === 'long';
  const next = clone(current);
  const old = { sl: current.sl, tp: current.tp, trail: !!current.trailAtr };

  if (Number(c.sl) > 0) {
    const sl = roundTo(Number(c.sl), r.tickSize);
    if (L ? sl >= price : sl <= price) throw permanentError(`SL ${sl} must be ${L ? 'below' : 'above'} the price ${price}`);
    next.sl = sl;
  }
  if (Number(c.tp) > 0) {
    const tp = roundTo(Number(c.tp), r.tickSize);
    if (L ? tp <= price : tp >= price) throw permanentError(`TP ${tp} must be ${L ? 'above' : 'below'} the price ${price}`);
    next.tp = tp;
    delete next.trailAtr;
    delete next.best;
  }
  if (c.trail === true && !next.trailAtr) {
    next.trailAtr = cfg.trend?.trailAtr ?? 3;
    next.best = price;
    next.tp = L ? next.entry * 100 : next.entry / 100;
  }
  validatePositionShape(s, next, cfg.market);
  const updated = await replacePositionExits({ ...cfg, symbol: s }, ex, r, state, save, next, { commandId: c.id });
  if (updated) {
    await alert(cfg, `${s} changed by owner: SL ${old.sl} -> ${updated.sl}, ${updated.trailAtr ? 'trailing stop on' : `TP ${old.trail ? 'trailing' : old.tp} -> ${updated.tp}`}`);
  }
  return updated;
}

export async function moveTrail(cfg, ex, rules, state, save, bar, atr) {
  const current = state.positions[cfg.symbol];
  if (!current || !Number.isFinite(atr)) return;
  const next = clone(current);
  const newSl = roundTo(trailStop(next, bar.h, bar.l, atr), rules.tickSize);
  if (Math.abs(newSl - current.sl) < rules.tickSize) {
    if (next.best !== current.best) {
      current.best = next.best;
      save();
    }
    return;
  }
  const old = current.sl;
  next.sl = newSl;
  const updated = await replacePositionExits(cfg, ex, rules, state, save, next);
  if (updated) log(`${cfg.symbol} trailing stop ${old} -> ${newSl}`);
}
