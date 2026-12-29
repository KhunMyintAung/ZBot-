import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { STRATEGY_NAMES } from './strategies.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Overrides exist for isolated tests and for running more than one bot instance with
// separate state. Dashboard, agent and bot for one account must use the same values.
export const STATE_DIR = process.env.ZBOT_STATE_DIR ? path.resolve(process.env.ZBOT_STATE_DIR) : path.join(ROOT, 'state');
export const DATA_DIR = process.env.ZBOT_DATA_DIR ? path.resolve(process.env.ZBOT_DATA_DIR) : path.join(ROOT, 'data');
export const ENV_FILE = process.env.ZBOT_ENV_FILE ? path.resolve(process.env.ZBOT_ENV_FILE) : path.join(ROOT, '.env');

// .env always wins, and can be re-read after the dashboard changes it.
export function reloadEnv() {
  if (fs.existsSync(ENV_FILE)) Object.assign(process.env, parseEnv(fs.readFileSync(ENV_FILE, 'utf8')));
}
reloadEnv();

// Ignore notes written after a value on the same line: "MODE=paper   ← note" or "MODE=paper  # note"
const clean = (v) => (v ?? '').split(/\s+(?:#|←)/)[0].trim();
const VALID_INTERVALS = new Set(['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d']);
const str = (k, d) => clean(process.env[k]) || d;
const bool = (k, d) => {
  const raw = clean(process.env[k]).toLowerCase();
  if (raw === '') return d;
  if (['true', '1', 'yes', 'on'].includes(raw)) return true;
  if (['false', '0', 'no', 'off'].includes(raw)) return false;
  throw new Error(`Config error: ${k} must be true or false`);
};
const num = (k, d) => {
  const raw = clean(process.env[k]);
  const v = Number(raw);
  if (raw === '') return d;
  if (!Number.isFinite(v)) throw new Error(`Config error: ${k} must be a finite number`);
  return v;
};

// CLI flags like --symbol ETHUSDT --market spot override .env
export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

export function loadConfig(flags = {}) {
  const market = String(flags.market ?? str('MARKET', 'futures')).toLowerCase();
  const c = {
    mode: String(flags.mode ?? str('MODE', 'paper')).toLowerCase(), // paper | testnet | live
    market, // spot | futures
    symbols: String(flags.symbols ?? flags.symbol ?? str('SYMBOLS', str('SYMBOL', 'BTCUSDT')))
      .toUpperCase().split(',').map((s) => s.trim()).filter(Boolean),
    maxOpen: Number(flags['max-open'] ?? num('MAX_OPEN_POSITIONS', 4)),
    interval: String(flags.interval ?? str('INTERVAL', '1h')),
    // Higher timeframe kept for analysis/bias only; entries run on INTERVAL.
    analysisInterval: String(flags['analysis-interval'] ?? str('ANALYSIS_INTERVAL', '4h')),
    strategy: String(flags.strategy ?? str('STRATEGY', 'regime')).toLowerCase(),
    // Owner reverse test: flip future signal sides (Long->Short, Short->Long).
    // Paper only; existing open positions are never flipped.
    reverseSignals: bool('REVERSE_SIGNALS', false),
    // Forex-only reverse test (owner 2026-12-25): crypto stays Normal.
    reverseForexSignals: bool('REVERSE_FOREX_SIGNALS', false),
    days: Number(flags.days ?? num('BACKTEST_DAYS', 730)),

    riskPct: Number(flags.risk ?? num('RISK_PCT', 0.5)), // Skill v1.1 default 0.50%, max 1%
    dailyLossPct: num('DAILY_LOSS_PCT', 2), // UTC daily halt, max 2%
    maxTradesPerDay: num('MAX_TRADES_PER_DAY', 5),
    leverage: Number(flags.leverage ?? num('LEVERAGE', 1)), // default 1x; explicit LEVERAGE is the authorized ceiling
    // Futures margin is per symbol on Binance. Isolated is the safe default: one
    // position cannot consume the whole account as cross-margin collateral.
    marginType: String(flags['margin-type'] ?? str('MARGIN_TYPE', 'isolated')).toLowerCase(),
    // Live keys must be IP-restricted and must not be able to move funds. The bot
    // verifies this through Binance's API-key permission endpoint before trading.
    requireIpRestrict: bool('REQUIRE_IP_RESTRICT', true),
    // Spot balances are commingled with bot holdings. Refuse a material pre-existing
    // base-asset balance unless the owner explicitly accepts that accounting risk.
    allowExistingSpotBalance: bool('ALLOW_EXISTING_SPOT_BALANCE', false),
    minRR: num('MIN_RR', 1.5),
    minRRMeanrev: num('MIN_RR_MEANREV', 1.0),
    trend: {
      exit: String(flags['trend-exit'] ?? str('TREND_EXIT', 'trail')).toLowerCase(), // trail | fixed
      trailAtr: Number(flags['trail-atr'] ?? num('TREND_TRAIL_ATR', 3)),
      slAtr: num('TREND_SL_ATR', 1.5),
      tpAtr: num('TREND_TP_ATR', 3),
      adxMin: Number(flags['adx-min'] ?? num('TREND_ADX_MIN', 0)),
      slope: str('TREND_SLOPE', 'false') === 'true',
    },

    // chart-pattern strategy: bias = only textbook-direction breakouts, any = every breakout
    pattern: {
      mode: str('PATTERN_MODE', 'bias').toLowerCase(),
      ema: str('PATTERN_EMA200', 'true') !== 'false',
      trailAtr: num('TREND_TRAIL_ATR', 3),
      slAtr: num('TREND_SL_ATR', 1.5),
    },

    // Fear & Greed filter (see src/fa.js). FA_FILTER=false turns it off.
    faFilter: String(flags['fa-filter'] ?? str('FA_FILTER', 'true')).toLowerCase() !== 'false',

    startBalance: Number(flags.balance ?? num('PAPER_BALANCE', 1000)),
    // Paper normally uses live public data. In locations where Binance live
    // public endpoints are restricted, testnet public data can drive paper mode.
    paperDataSource: String(flags['paper-data-source'] ?? str('PAPER_DATA_SOURCE', 'live')).toLowerCase(),
    // Optional Forex/Gold paper account (paper mode only, Yahoo Finance public data).
    forexPaperEnabled: bool('FOREX_PAPER_ENABLED', false),
    forexPaperBalance: num('FOREX_PAPER_BALANCE', 1000),
    forexInterval: String(flags['forex-interval'] ?? str('FOREX_INTERVAL', '5m')),
    forexStrategy: String(flags['forex-strategy'] ?? str('FOREX_STRATEGY', 'combo')),
    forexSymbols: String(flags['forex-symbols'] ?? str('FOREX_SYMBOLS', 'EURUSD,GBPUSD,USDJPY,AUDUSD,XAUUSD'))
      .toUpperCase().split(',').map((x) => x.trim()).filter(Boolean),
    // Subset allowed to open new Forex paper entries; the rest are analysis
    // only (existing positions are still managed). Empty = all forexSymbols.
    forexEntrySymbols: String(flags['forex-entry-symbols'] ?? str('FOREX_ENTRY_SYMBOLS', ''))
      .toUpperCase().split(',').map((x) => x.trim()).filter(Boolean),
    feePct: num('FEE_PCT', market === 'spot' ? 0.1 : 0.05),
    slippagePct: num('SLIPPAGE_PCT', 0.02),
    spreadPct: num('SPREAD_PCT', 0.01), // modeled half-spread cost in backtest/paper sizing
    fundingPct8h: num('FUNDING_PCT_8H', NaN), // NaN = unverified; set to model assumed funding
    pollSeconds: num('POLL_SECONDS', 20),

    apiKey: str('BINANCE_API_KEY', ''),
    apiSecret: str('BINANCE_API_SECRET', ''),
    telegramToken: str('TELEGRAM_BOT_TOKEN', ''),
    telegramChatId: str('TELEGRAM_CHAT_ID', ''),
    // Community group / channel: gets trade signals (open/close) and news, read-only. Empty = off.
    telegramGroupId: str('TELEGRAM_GROUP_ID', ''),
    groupShare: str('GROUP_SHARE', 'trades,news,listings').toLowerCase(),
    liveConfirm: str('LIVE_CONFIRM', '') === 'YES',
  };
  c.allowShort = c.market === 'futures';
  c.symbol = c.symbols[0]; // single-coin commands use the first one
  validate(c);
  return c;
}

function validate(c) {
  const errs = [];
  if (!['paper', 'testnet', 'live'].includes(c.mode)) errs.push('MODE must be paper, testnet or live');
  if (!['spot', 'futures'].includes(c.market)) errs.push('MARKET must be spot or futures');
  if (!VALID_INTERVALS.has(c.interval)) errs.push(`INTERVAL must be one of: ${[...VALID_INTERVALS].join(', ')}`);
  if (c.analysisInterval !== '4h') errs.push('ANALYSIS_INTERVAL must be 4h (analysis/bias only; entries use INTERVAL)');
  if (!STRATEGY_NAMES.includes(c.strategy)) errs.push(`STRATEGY must be one of: ${STRATEGY_NAMES.join(', ')}`);
  if (!(c.riskPct > 0 && c.riskPct <= 1)) errs.push('RISK_PCT must be > 0 and <= 1 (Skill v1.1 per-setup max; default 0.5)');
  if (!(c.dailyLossPct > 0 && c.dailyLossPct <= 2)) errs.push('DAILY_LOSS_PCT must be > 0 and <= 2 (Skill v1.1 UTC daily halt; set existing 3 to 2 before restart)');
  if (c.market === 'futures' && !(Number.isInteger(c.leverage) && c.leverage >= 1 && c.leverage <= 10)) errs.push('LEVERAGE must be an integer from 1 to 10 (the bot refuses more)');
  if (!['isolated', 'crossed'].includes(c.marginType)) errs.push('MARGIN_TYPE must be isolated or crossed');
  if (!c.symbols.length) errs.push('SYMBOLS is empty');
  if (new Set(c.symbols).size !== c.symbols.length) errs.push('SYMBOLS contains duplicates');
  if (c.symbols.some((s) => !/^[A-Z0-9]{5,20}$/.test(s))) errs.push('SYMBOLS must contain Binance-style uppercase alphanumeric trading symbols');
  if (!Number.isInteger(c.maxOpen) || c.maxOpen < 1 || c.maxOpen > 10) errs.push('MAX_OPEN_POSITIONS must be an integer from 1 to 10');
  if (!Number.isInteger(c.maxTradesPerDay) || c.maxTradesPerDay < 1 || c.maxTradesPerDay > 100) errs.push('MAX_TRADES_PER_DAY must be an integer from 1 to 100');
  if (!Number.isInteger(c.days) || c.days < 1 || c.days > 3650) errs.push('BACKTEST_DAYS must be an integer from 1 to 3650');
  if (!Number.isInteger(c.pollSeconds) || c.pollSeconds < 1 || c.pollSeconds > 300) errs.push('POLL_SECONDS must be an integer from 1 to 300');
  if (!(Number.isFinite(c.startBalance) && c.startBalance > 0)) errs.push('PAPER_BALANCE must be a positive number');
  if (!['live', 'testnet'].includes(c.paperDataSource)) errs.push('PAPER_DATA_SOURCE must be live or testnet');
  if (c.paperDataSource === 'testnet' && c.mode !== 'paper') errs.push('PAPER_DATA_SOURCE=testnet is only valid with MODE=paper');
  if (c.forexPaperEnabled && c.mode !== 'paper') errs.push('FOREX_PAPER_ENABLED is only valid with MODE=paper');
  if (!(Number.isFinite(c.forexPaperBalance) && c.forexPaperBalance > 0)) errs.push('FOREX_PAPER_BALANCE must be a positive number');
  if (!['5m', '15m', '1h'].includes(c.forexInterval)) errs.push('FOREX_INTERVAL must be 5m, 15m or 1h');
  if (!STRATEGY_NAMES.includes(c.forexStrategy) || ['breakout4h', 'breakout1h'].includes(c.forexStrategy)) errs.push('FOREX_STRATEGY must be a non-Donchian-breakout strategy; breakout1h/breakout4h are crypto paper only');
  const forexSupported = new Set(['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'XAUUSD']);
  if (!c.forexSymbols.length || c.forexSymbols.some((x) => !forexSupported.has(x))) errs.push('FOREX_SYMBOLS must be a comma list of EURUSD, GBPUSD, USDJPY, AUDUSD, XAUUSD');
  if (new Set(c.forexSymbols).size !== c.forexSymbols.length) errs.push('FOREX_SYMBOLS contains duplicates');
  if (c.forexEntrySymbols.some((x) => !c.forexSymbols.includes(x))) errs.push('FOREX_ENTRY_SYMBOLS must be a subset of FOREX_SYMBOLS');
  if (new Set(c.forexEntrySymbols).size !== c.forexEntrySymbols.length) errs.push('FOREX_ENTRY_SYMBOLS contains duplicates');
  if (!(Number.isFinite(c.feePct) && c.feePct >= 0 && Number.isFinite(c.slippagePct) && c.slippagePct >= 0 && Number.isFinite(c.spreadPct) && c.spreadPct >= 0)) errs.push('FEE_PCT, SLIPPAGE_PCT and SPREAD_PCT must be non-negative numbers');
  if ((c.reverseSignals || c.reverseForexSignals) && c.mode !== 'paper') errs.push('REVERSE_SIGNALS is paper-only (owner reverse test); MODE must be paper');
  if (c.strategy === 'breakout4h' && c.mode !== 'paper') errs.push('STRATEGY=breakout4h is paper-only (Bot 4H Breakout); MODE must be paper');
  if (c.strategy === 'breakout4h' && c.interval !== '4h') errs.push('STRATEGY=breakout4h requires INTERVAL=4h');
  if (c.strategy === 'breakout4h' && c.market !== 'futures') errs.push('STRATEGY=breakout4h requires MARKET=futures (USD-M perpetuals)');
  if (c.strategy === 'breakout1h' && c.mode !== 'paper') errs.push('STRATEGY=breakout1h is paper-only (1H entry, 4H analysis); MODE must be paper');
  if (c.strategy === 'breakout1h' && c.interval !== '1h') errs.push('STRATEGY=breakout1h requires INTERVAL=1h');
  if (c.strategy === 'breakout1h' && c.market !== 'futures') errs.push('STRATEGY=breakout1h requires MARKET=futures (USD-M perpetuals)');
  if (!(Number.isFinite(c.minRR) && c.minRR > 0 && Number.isFinite(c.minRRMeanrev) && c.minRRMeanrev > 0)) errs.push('MIN_RR values must be positive numbers');
  if (!['trail', 'fixed'].includes(c.trend.exit)) errs.push('TREND_EXIT must be trail or fixed');
  if (!(Number.isFinite(c.trend.trailAtr) && c.trend.trailAtr > 0 && Number.isFinite(c.trend.slAtr) && c.trend.slAtr > 0 && Number.isFinite(c.trend.tpAtr) && c.trend.tpAtr > 0)) errs.push('Trend ATR multipliers must be positive finite numbers');
  if (!(Number.isFinite(c.trend.adxMin) && c.trend.adxMin >= 0 && c.trend.adxMin <= 100)) errs.push('TREND_ADX_MIN must be between 0 and 100');
  if (!['bias', 'any'].includes(c.pattern.mode)) errs.push('PATTERN_MODE must be bias or any');
  // Total open risk (2% cap) is enforced at sizing time in risk.js, so a
  // larger MAX_OPEN_POSITIONS simply sizes later candidates smaller/blocked.
  if (errs.length) throw new Error('Config error:\n  - ' + errs.join('\n  - '));
}
