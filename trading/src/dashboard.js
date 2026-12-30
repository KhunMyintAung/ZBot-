import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ROOT, STATE_DIR, loadConfig, reloadEnv } from './config.js';
import { Binance } from './binance.js';
import { botProcess, readControl, writeControl, queueCommand, pendingCommands } from './control.js';
import { log } from './notify.js';
import { mmkApi } from './mmk.js';
import { teamStatus } from './team.js';
import {
  readState, journalRows, logTail, backtestTrades, startBot as startBotWith, getLastStartError,
  currentSettings, saveSettings as saveSettingsShared, keyStatus, saveKeys, chartData, parseCsv,
} from './service.js';
import { FOREX_SYMBOLS, forexPnl } from './forex.js';
import { predictGhostCandle, GHOST_SYMBOLS, detectPattern } from './ghost-candle.js';
import { readTechMode } from './tech-mode.js';
import { ghostLessons } from './ghost-telegram.js';
import { ema } from './indicators.js';

// Ghost Candle chart data: live 15m candles (testnet fallback where live is
// region-blocked) + next-candle prediction + graded lesson for the symbol.
const ghostCache = new Map();
const ghostApiHits = new Map(); // ip -> timestamps, for 429 + Retry-After
async function ghostData(symbol, tf = '1h') {
  tf = tf === '15m' ? '15m' : '1h';
  if (!GHOST_SYMBOLS.includes(symbol)) throw new Error(`${symbol} is not a Ghost Candle symbol`);
  const hit = ghostCache.get(symbol + tf);
  if (hit && Date.now() - hit.at < 800) return hit.data;
  let source = (process.env.GHOST_DATA_SOURCE ?? 'live').toLowerCase() === 'testnet' ? 'testnet' : 'live';
  // 1 month of candles (owner: chart/signals disappearing, download ~1 month).
  // 1h: 720 bars. 15m: 2880 bars via pagination. Cached 60s; WS keeps live.
  const want = tf === '1h' ? 721 : 2881;
  const fetchMonth = async (src) => {
    const ex = new Binance({ ...cfg, market: 'futures', mode: 'paper', paperDataSource: src });
    const out = []; let endTime;
    while (out.length < want) {
      const rows = await ex.klines(symbol, tf, { limit: Math.min(1500, want - out.length), endTime });
      if (!rows.length) break;
      out.unshift(...rows); endTime = rows[0].t - 1;
      if (rows.length < 2) break;
    }
    return out;
  };
  let raw;
  if (hit?.raw && Date.now() - hit.rawAt < 60000) { raw = hit.raw; source = hit.data.source; }
  else {
    try { raw = await fetchMonth(source); }
    catch (e) { if (source !== 'live') throw e; source = 'testnet'; raw = await fetchMonth(source); }
  }
  const forming = raw.at(-1)?.closeT >= Date.now() ? raw.at(-1) : null;
  const ks = raw.filter((k) => k.closeT < Date.now());
  let records = [];
  try { records = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'ghost-history.json'), 'utf8')).records ?? []; } catch { /* none yet */ }
  const lesson = ghostLessons(records, tf)[symbol];
  const candles = ks; const predCandles = ks.slice(-50);
  const closes = ks.map((k) => k.c);
  const e9 = ema(closes, 9), e21 = ema(closes, 21);
  // Prefer the recorded AI prediction for the candle now forming.
  const recorded = forming
    ? records.filter((r) => r.symbol === symbol && (r.tf ?? '15m') === tf && r.pred.predicted_candle.time === Math.floor(forming.t / 1000)).at(-1)?.pred
    : null;
  const data = {
    symbol, tf, source, lesson, forming,
    prediction: recorded ?? { ...predictGhostCandle(predCandles, lesson, tf === '1h' ? 3600000 : 900000), engine: 'quant' },
    candles: candles.map((k, i) => ({ ...k, e9: e9[i], e21: e21[i] })),
    graded: records.filter((r) => r.symbol === symbol && (r.tf ?? '15m') === tf && r.actual).map((r) => ({ time: r.pred.predicted_candle.time, bias: r.pred.bias, confidence: r.pred.confidence, hit: r.hit })),
  };
  ghostCache.set(symbol + tf, { at: Date.now(), raw, rawAt: hit?.raw && raw === hit.raw ? hit.rawAt : Date.now(), data });
  return data;
}
import {
  verifyPassword, newSession, validSession, endSession, sessionCookie, clearCookie, cookieToken,
  loginAllowed, loginFailed, loginOk,
} from './auth.js';

// Local web dashboard + control panel. Listens on 127.0.0.1 only.
// It never sends orders itself: Close/Stop are queued for the bot, which does the work.
// It never shows or edits API keys, MODE or LIVE_CONFIRM.
const PAGE = path.join(ROOT, 'dashboard', 'index.html');
const GHOST_PAGE = path.join(ROOT, 'dashboard', 'ghost.html');

let cfg = loadConfig();
let ex = new Binance({ ...cfg, mode: 'paper' }); // public prices only
let AUTH_ON = false;

// ---------- Forex/Gold paper dashboard data ----------
let forexCache = { at: 0, markets: [], errors: [] };
let forexRefreshing = null;
async function forexMarkets(cfg) {
  if (!cfg.forexPaperEnabled) return { markets: [], errors: [] };
  if (Date.now() - forexCache.at < 30000) return forexCache;
  if (forexCache.at && !forexRefreshing) {
    // Refresh in the background so a slow Yahoo response never stalls /api/status.
    forexRefreshing = refreshForexMarkets(cfg).finally(() => { forexRefreshing = null; });
    return forexCache;
  }
  return refreshForexMarkets(cfg);
}

async function refreshForexMarkets(cfg) {
  const defs = FOREX_SYMBOLS.filter((d) => cfg.forexSymbols.includes(d.symbol));
  const settled = await Promise.allSettled(defs.map(async (def) => {
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(def.yahoo)}?interval=${cfg.forexInterval}&range=1d`;
    const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`${def.symbol} Yahoo HTTP ${res.status}`);
    const json = await res.json();
    const meta = json.chart?.result?.[0]?.meta;
    const price = Number(meta?.regularMarketPrice);
    if (!(price > 0)) throw new Error(`${def.symbol} Yahoo returned no price`);
    return {
      symbol: def.symbol, label: def.label, digits: def.digits, isProxy: def.symbol === 'XAUUSD',
      price, changePct24h: Number(meta?.regularMarketChangePercent ?? NaN),
      high24h: Number(meta?.regularMarketDayHigh ?? NaN), low24h: Number(meta?.regularMarketDayLow ?? NaN),
      marketTime: Number(meta?.regularMarketTime ?? 0) * 1000,
    };
  }));
  const markets = [], errors = [];
  settled.forEach((r, i) => r.status === 'fulfilled' ? markets.push(r.value) : errors.push(r.reason?.message ?? `${defs[i].symbol} data error`));
  // Keep last good prices if Yahoo has a transient outage.
  forexCache = { at: Date.now(), markets: markets.length ? markets : forexCache.markets, errors };
  return forexCache;
}

export async function forexDashboardData(cfg) {
  const statePath = path.join(STATE_DIR, 'forex-paper-portfolio.json');
  const journalPath = path.join(STATE_DIR, 'forex-journal.csv');
  let state = null;
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { /* not started yet */ }
  let journal = [];
  try {
    journal = parseCsv(fs.readFileSync(journalPath, 'utf8')).map((r) => ({
      closedAt: r.closed_at, symbol: r.symbol, side: r.side,
      entry: Number(r.entry), exit: Number(r.exit), qty: Number(r.qty),
      pnl: Number(r.pnl_usd), why: r.why, reason: r.reason,
    })).filter((r) => r.symbol && Number.isFinite(r.pnl));
  } catch { /* no closed forex trades yet */ }
  const { markets, errors } = await forexMarkets(cfg).catch((e) => ({ markets: [], errors: [e.message] }));
  const priceBySymbol = Object.fromEntries(markets.map((m) => [m.symbol, m.price]));
  const positions = Object.entries(state?.positions ?? {}).map(([symbol, pos]) => {
    const def = FOREX_SYMBOLS.find((d) => d.symbol === symbol) ?? { symbol, digits: 5 };
    const current = priceBySymbol[symbol];
    return {
      symbol, label: def.label ?? symbol, digits: def.digits ?? 5, ...pos,
      current: Number.isFinite(current) ? current : null,
      unrealizedPnl: Number.isFinite(current) ? forexPnl(def, pos, current) : null,
    };
  });
  const wins = journal.filter((r) => r.pnl > 0).length;
  return {
    enabled: !!cfg.forexPaperEnabled,
    interval: cfg.forexInterval,
    symbols: cfg.forexSymbols,
    startBalance: cfg.forexPaperBalance,
    dataSource: 'Yahoo Finance public data (Gold via GC futures proxy)',
    state,
    markets,
    errors,
    positions,
    journal: {
      totalClosed: journal.length,
      totalPnl: journal.reduce((a, r) => a + r.pnl, 0),
      wins,
      losses: journal.length - wins,
      winRatePct: journal.length ? wins / journal.length * 100 : null,
      recent: [...journal].sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt)).slice(0, 20),
    },
  };
}

async function status() {
  // Settings may have been changed from Telegram.
  reloadEnv();
  const next = loadConfig();
  if (next.market !== cfg.market) ex = new Binance({ ...next, mode: 'paper' });
  cfg = next;
  const state = readState(cfg);
  const log = logTail(30);
  let prices = {}, markets = [];
  try {
    markets = await Promise.all(cfg.symbols.map((s) => ex.ticker24h(s)));
    prices = Object.fromEntries(markets.map((m) => [m.symbol, m.price]));
  } catch {
    try { prices = Object.fromEntries(await Promise.all(cfg.symbols.map(async (s) => [s, await ex.price(s)]))); } catch { /* offline */ }
    markets = cfg.symbols.map((symbol) => ({ symbol, price: prices[symbol] ?? null, changePct24h: null, high24h: null, low24h: null }));
  }

  const journal = journalRows(cfg);
  const forex = await forexDashboardData(cfg);
  const proc = botProcess();
  const heartbeatAge = state?.heartbeat ? Date.now() - state.heartbeat : null;
  return {
    now: Date.now(),
    authOn: AUTH_ON,
    config: {
      mode: cfg.mode, market: cfg.market, symbols: cfg.symbols, interval: cfg.interval, strategy: cfg.strategy,
      riskPct: cfg.riskPct, maxOpen: cfg.maxOpen, dailyLossPct: cfg.dailyLossPct, leverage: cfg.leverage,
      maxTradesPerDay: cfg.maxTradesPerDay, startBalance: cfg.startBalance, feePct: cfg.feePct,
      paperDataSource: cfg.paperDataSource, forexPaperEnabled: cfg.forexPaperEnabled,
      forexPaperBalance: cfg.forexPaperBalance, forexInterval: cfg.forexInterval, forexSymbols: cfg.forexSymbols,
    },
    bot: {
      running: !!proc,
      pid: proc?.pid ?? null,
      started: proc?.started ?? null,
      // running under a different MODE/MARKET than the .env the dashboard shows
      otherAccount: proc && (proc.mode !== cfg.mode || proc.market !== cfg.market) ? `${proc.mode} ${proc.market}` : null,
      heartbeatAge,
      netRetry: /network retry/.test(log.at(-1) ?? ''),
      lastStartError: getLastStartError(),
    },
    control: readControl(),
    pending: pendingCommands({ includeProcessing: true }).map((c) => ({ type: c.type, symbol: c.symbol, at: c.at, status: c.status, attempts: c.attempts ?? 0, nextAttemptAt: c.nextAttemptAt ?? null, expiresAt: c.expiresAt ?? null })),
    state,
    prices,
    markets,
    journal,
    forex,
    log,
  };
}

// The Telegram agent may have changed .env; always start with the current settings.
function startBot() {
  cfg = loadConfig();
  ex = new Binance({ ...cfg, mode: 'paper' });
  return startBotWith(cfg);
}

async function saveSettings(values) {
  const r = await saveSettingsShared(values);
  cfg = r.cfg;
  ex = new Binance({ ...cfg, mode: 'paper' });
  return { ok: true, message: r.message };
}

// ---------- http ----------
async function readJson(req) {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 20000) throw new Error('body too large'); }
  return body ? JSON.parse(body) : {};
}

const LOGIN_PAGE = path.join(ROOT, 'dashboard', 'login.html');
const MMK_DOCS = path.join(ROOT, 'dashboard', 'mmk-api.html');

export function startDashboard(_cfg, port = 8787) {
  // DASHBOARD_PUBLIC_HOST = the domain people open on the VPS (Caddy forwards it to 127.0.0.1).
  const publicHost = (process.env.DASHBOARD_PUBLIC_HOST ?? '').trim().toLowerCase();
  const pwHash = (process.env.DASHBOARD_PASSWORD_HASH ?? '').trim();
  const needLogin = !!publicHost || !!pwHash;
  AUTH_ON = needLogin;
  if (publicHost && !pwHash) {
    console.error('DASHBOARD_PUBLIC_HOST is set but there is no password.\nRun: node src/index.js set-password');
    process.exit(1);
  }
  const okHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, ...(publicHost ? [publicHost] : [])]);
  const secure = !!publicHost; // public = behind HTTPS
  const clientIp = (req) => (publicHost ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket.remoteAddress;

  const send = (res, code, type, body, extra = {}) => {
    res.writeHead(code, {
      'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...extra,
    });
    res.end(body);
  };
  const json = (res, code, obj, extra) => send(res, code, 'application/json', JSON.stringify(obj), extra);
  const mmkHits = new Map(); // ip -> request times in the last minute (public /api/mmk)

  const server = http.createServer(async (req, res) => {
    try {
      // Only known host names (blocks DNS-rebinding and other websites posting to us).
      if (!okHosts.has(String(req.headers.host).toLowerCase())) return send(res, 403, 'text/plain', 'forbidden host');
      const url = new URL(req.url, 'http://localhost');

      // ---- public, read-only MMK rates API (no login; any website or app may read it) ----
      if (req.method === 'GET' && (url.pathname === '/api/mmk/docs' || url.pathname === '/mmk-api')) {
        return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(MMK_DOCS), { 'cache-control': 'public, max-age=300' });
      }
      if (url.pathname === '/api/mmk') {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'cache-control': 'public, max-age=300' };
        if (req.method === 'OPTIONS') return send(res, 204, 'text/plain', '', cors);
        if (req.method !== 'GET') return json(res, 405, { error: 'GET only' }, cors);
        const ip = clientIp(req), now = Date.now();
        const hit = (mmkHits.get(ip) ?? []).filter((t) => now - t < 60e3);
        if (hit.length >= 60) return json(res, 429, { error: 'Too many requests (60 per minute)' }, cors);
        mmkHits.set(ip, [...hit, now]);
        if (mmkHits.size > 5000) mmkHits.clear();
        try { return json(res, 200, await mmkApi(url.searchParams), cors); }
        catch (e) { return json(res, /amount|rate for/.test(e.message) ? 400 : 503, { error: e.message }, cors); }
      }

      // ---- public Ghost Candle PWA (owner: no password, installable) ----
      if (req.method === 'GET' && (url.pathname === '/ghost' || url.pathname === '/ghost/')) {
        return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(GHOST_PAGE), { 'cache-control': 'public, max-age=60' });
      }
      if (req.method === 'GET' && url.pathname === '/ghost-manifest.webmanifest') {
        return send(res, 200, 'application/manifest+json', fs.readFileSync(path.join(ROOT, 'dashboard', 'ghost-manifest.webmanifest')), { 'cache-control': 'public, max-age=3600' });
      }
      if (req.method === 'GET' && url.pathname === '/ghost-sw.js') {
        return send(res, 200, 'text/javascript; charset=utf-8', fs.readFileSync(path.join(ROOT, 'dashboard', 'ghost-sw.js')), { 'cache-control': 'public, max-age=60', 'service-worker-allowed': '/' });
      }
      if (req.method === 'GET' && /^\/ghost-icon-(192|512)\.png$/.test(url.pathname)) {
        return send(res, 200, 'image/png', fs.readFileSync(path.join(ROOT, 'dashboard', url.pathname.slice(1))), { 'cache-control': 'public, max-age=86400' });
      }
      if (url.pathname === '/api/ghost-public') {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' };
        if (req.method === 'OPTIONS') return send(res, 204, 'text/plain', '', cors);
        if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'GET only' }, cors);
        try {
          const data = await ghostData(String(url.searchParams.get('symbol') ?? 'ZECUSDT').toUpperCase(), url.searchParams.get('tf') ?? url.searchParams.get('timeframe') ?? '1h');
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors });
          return res.end(JSON.stringify({ ...data, techMode: readTechMode() }));
        } catch (e) { return json(res, 503, { ok: false, error: e.message }, cors); }
      }

      // GhostCandleForecastProps API for the owner's React hook:
      // GET /api/ghost-candle?symbol=ZECUSDT&timeframe=1h
      if (url.pathname === '/api/ghost-candle') {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-expose-headers': 'Retry-After' };
        if (req.method === 'OPTIONS') return send(res, 204, 'text/plain', '', cors);
        if (req.method !== 'GET') return json(res, 405, { error: 'GET only' }, cors);
        const ip = clientIp(req), now = Date.now();
        const hits = (ghostApiHits.get(ip) ?? []).filter((t) => now - t < 60e3);
        if (hits.length >= 120) {
          const retryAfter = Math.max(1, Math.ceil((hits[0] + 60e3 - now) / 1000));
          return json(res, 429, { error: 'Too many requests (120 per minute)' }, { ...cors, 'retry-after': String(retryAfter) });
        }
        hits.push(now); ghostApiHits.set(ip, hits);
        if (ghostApiHits.size > 5000) ghostApiHits.clear();
        try {
          const symbol = String(url.searchParams.get('symbol') ?? 'ZECUSDT').toUpperCase();
          const d = await ghostData(symbol, url.searchParams.get('timeframe') ?? '1h');
          const g = d.prediction.predicted_candle;
          const det = detectPattern(d.candles.slice(-42));
          const fmt = (v) => v >= 1 ? v.toFixed(2) : v.toFixed(5);
          const payload = {
            symbol: symbol.replace('USDT', ' / USDT'),
            timeframe: d.tf,
            bias: d.prediction.bias.toUpperCase(),
            confidence: d.prediction.confidence,
            ohlc: { open: fmt(g.open), high: fmt(g.high), low: fmt(g.low), close: fmt(g.close) },
            pattern: det.pattern,
            resistance: fmt(det.resistance),
            support: fmt(det.support),
            reasoning: d.prediction.reason,
            bullishPct: d.prediction.bias === 'Bullish' ? d.prediction.confidence : d.prediction.bias === 'Bearish' ? 100 - d.prediction.confidence : 50,
            bearishPct: d.prediction.bias === 'Bearish' ? d.prediction.confidence : d.prediction.bias === 'Bullish' ? 100 - d.prediction.confidence : 50,
            winRate: d.lesson.samples ? Math.round(d.lesson.hits / d.lesson.samples * 100) : null,
            graded: d.lesson.samples ?? 0,
            updatedAt: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Rangoon' }) + ' MMT',
          };
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors });
          return res.end(JSON.stringify(payload));
        } catch (e) { return json(res, 503, { error: e.message }, cors); }
      }

      // ---- login ----
      if (needLogin) {
        if (req.method === 'GET' && url.pathname === '/login') return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(LOGIN_PAGE));
        if (req.method === 'POST' && url.pathname === '/api/login') {
          const ip = clientIp(req);
          if (!loginAllowed(ip)) return json(res, 429, { ok: false, error: 'Password မှား ၅ ကြိမ်ဖြစ်လို့ ၁၅ မိနစ် ပိတ်ထားပါတယ်။' });
          const body = await readJson(req);
          if (!verifyPassword(body.password ?? '', pwHash)) {
            loginFailed(ip);
            log(`dashboard login FAILED from ${ip}`);
            return json(res, 401, { ok: false, error: 'Password မှားနေပါတယ်။' });
          }
          loginOk(ip);
          log(`dashboard login from ${ip}`);
          return json(res, 200, { ok: true }, { 'set-cookie': sessionCookie(newSession(), secure) });
        }
        if (!validSession(cookieToken(req))) {
          if (req.method === 'GET' && url.pathname === '/') return send(res, 302, 'text/plain', '', { location: '/login' });
          return json(res, 401, { ok: false, error: 'login required' });
        }
        if (req.method === 'POST' && url.pathname === '/api/logout') {
          endSession(cookieToken(req));
          return json(res, 200, { ok: true }, { 'set-cookie': clearCookie(secure) });
        }
      }

      if (req.method === 'GET') {
        if (url.pathname === '/') return send(res, 200, 'text/html; charset=utf-8', fs.readFileSync(PAGE));
        if (url.pathname === '/api/status') return json(res, 200, await status());
        if (url.pathname === '/api/team') { reloadEnv(); return json(res, 200, await teamStatus(loadConfig())); }
        if (url.pathname === '/api/backtest') return json(res, 200, backtestTrades(cfg));
        if (url.pathname === '/api/settings') return json(res, 200, currentSettings());
        if (url.pathname === '/api/keys') return json(res, 200, keyStatus());
        if (url.pathname === '/api/chart') return json(res, 200, await chartData(cfg, String(url.searchParams.get('symbol') ?? cfg.symbol).toUpperCase()));
        if (url.pathname === '/api/ghost') return json(res, 200, await ghostData(String(url.searchParams.get('symbol') ?? 'ZECUSDT').toUpperCase(), url.searchParams.get('tf') ?? url.searchParams.get('timeframe') ?? '1h'));
        return send(res, 404, 'text/plain', 'not found');
      }

      if (req.method !== 'POST') return send(res, 405, 'text/plain', 'method not allowed');
      const origin = req.headers.origin;
      if ((origin && !okHosts.has(origin.replace(/^https?:\/\//, ''))) || req.headers['x-zbot'] !== '1'
        || !String(req.headers['content-type']).startsWith('application/json')) {
        return send(res, 403, 'text/plain', 'forbidden');
      }
      const body = await readJson(req);
      const needBot = () => { if (!botProcess()) throw new Error('Bot is not running'); };

      switch (url.pathname) {
        case '/api/start': { const r = startBot(); writeControl({ wantRunning: true }); return json(res, 200, r); }
        case '/api/stop': needBot(); queueCommand({ type: 'stop' }); writeControl({ wantRunning: false }); return json(res, 200, { ok: true, message: 'Stop sent. Bot will stop within a few seconds.' });
        case '/api/pause': writeControl({ paused: !!body.paused }); return json(res, 200, { ok: true, message: body.paused ? 'Paused: no new trades.' : 'Resumed.' });
        case '/api/close': {
          needBot();
          const st = readState(cfg);
          if (!st?.positions?.[body.symbol]) throw new Error(`No open position for ${body.symbol}`);
          queueCommand({ type: 'close', symbol: body.symbol });
          return json(res, 200, { ok: true, message: `Closing ${body.symbol}…` });
        }
        case '/api/close-all': needBot(); queueCommand({ type: 'closeAll' }); return json(res, 200, { ok: true, message: 'Closing all positions…' });
        case '/api/settings': return json(res, 200, await saveSettings(body.values ?? {}));
        case '/api/keys': {
          // Keys need the password typed again (a stolen/left-open session alone is not enough).
          if (pwHash) {
            const ip = clientIp(req);
            if (!loginAllowed(ip)) return json(res, 429, { ok: false, error: 'Password မှား ၅ ကြိမ်ဖြစ်လို့ ၁၅ မိနစ် ပိတ်ထားပါတယ်။' });
            if (!verifyPassword(String(body.password ?? ''), pwHash)) { loginFailed(ip); log(`dashboard key save: wrong password from ${ip}`); throw new Error('Dashboard password မှားနေပါတယ်။'); }
            loginOk(ip);
          }
          const changed = saveKeys(body.values ?? {});
          log(`dashboard: API keys updated (${changed.join(', ')})`);
          const botKeys = changed.some((k) => k.startsWith('BINANCE'));
          return json(res, 200, { ok: true, message: `Saved: ${changed.join(', ')}. Telegram agent restarts by itself in ~30s.${botKeys ? ' Binance keys are used after the bot is stopped and started again.' : ''}`, keys: keyStatus() });
        }
        default: return send(res, 404, 'text/plain', 'not found');
      }
    } catch (e) {
      json(res, 400, { ok: false, error: e.message });
    }
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`Dashboard: http://localhost:${port}${publicHost ? `  public: https://${publicHost}` : ''}` +
      `${needLogin ? '  (password login on)' : ''}  (Ctrl+C to stop the dashboard; the bot keeps running)`);
    // After a server reboot, start the bot again if it was running before.
    if (readControl().wantRunning && !botProcess()) {
      try { startBot(); log('Dashboard restarted the bot (it was running before the restart).'); }
      catch (e) { log(`Auto-start failed: ${e.message}`); }
    }
  });
}
