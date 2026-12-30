// Sudden price spike/drop watcher (owner directive 2026-12-30:
// "ရုတ်တရပ် ဈေးထိုးတက်တာတွေလည်း သိရမှာလေ").
// Every 2 minutes via systemd timer: checks fixed watchlist + owner's
// live Futures position symbols (signed READ-ONLY GET, never orders).
// Alerts Telegram once per symbol/direction per 30 min when move is sudden:
// majors >=2% in 5m, alts >=3.5% in 5m, or any >=6% in 15m.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig, STATE_DIR } from './config.js';
import { telegram, log } from './notify.js';
import { aiBrainTechDecision, writeTechMode } from './tech-mode.js';

const FIXED = ['BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','ZECUSDT','WLDUSDT','HYPEUSDT','MAGMAUSDT','SPXUSDT'];
const MAJORS = new Set(['BTCUSDT','ETHUSDT','SOLUSDT','BNBUSDT','ZECUSDT']);
const BASE = process.env.SPIKE_DATA === 'testnet' ? 'https://testnet.binancefuture.com' : 'https://fapi.binance.com';
const FILE = path.join(STATE_DIR, 'spike-watch.json');
const DRY = process.env.SPIKE_DRY === '1';

async function positionSymbols(cfg) {
  if (!cfg.apiKey || !cfg.apiSecret) return [];
  try {
    const qs = `timestamp=${Date.now()}`;
    const sig = crypto.createHmac('sha256', cfg.apiSecret).update(qs).digest('hex');
    const r = await fetch(`${BASE}/fapi/v2/account?${qs}&signature=${sig}`,
      { headers: { 'X-MBX-APIKEY': cfg.apiKey }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return [];
    const d = await r.json();
    return (d.positions || []).filter(p => Math.abs(+p.notional) >= 100).map(p => p.symbol); // dust positions မပါ
  } catch { return []; }
}

export function spikeCheck(hist, symbol, price, now) {
  const at = (ms) => { let v = null; for (const [t, p] of hist) { if (t <= now - ms) v = p; else break; } return v; };
  const p5 = at(5 * 60e3), p15 = at(15 * 60e3);
  const ch5 = p5 ? (price / p5 - 1) * 100 : 0;
  const ch15 = p15 ? (price / p15 - 1) * 100 : 0;
  const lim5 = MAJORS.has(symbol) ? 2 : 5;
  if (Math.abs(ch5) >= lim5) return { window: '5m', ch: ch5 };
  if (Math.abs(ch15) >= 6) return { window: '15m', ch: ch15 };
  return null;
}

async function main() {
  const cfg = loadConfig();
  const now = Date.now();
  let state = { hist: {}, alerted: {} };
  try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { /* first run */ }
  const syms = [...new Set([...FIXED, ...(await positionSymbols(cfg))])];
  const r = await fetch(`${BASE}/fapi/v1/ticker/price?symbols=${encodeURIComponent(JSON.stringify(syms))}`,
    { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`ticker HTTP ${r.status}`);
  const rows = await r.json();
  for (const row of rows) {
    const price = +row.price;
    const hist = (state.hist[row.symbol] ||= []);
    const hit = spikeCheck(hist, row.symbol, price, now);
    hist.push([now, price]);
    state.hist[row.symbol] = hist.filter(([t]) => t > now - 20 * 60e3);
    if (!hit) continue;
    const dir = hit.ch > 0 ? 'up' : 'down';
    const key = `${row.symbol}:${dir}`;
    if (now - (state.alerted[key] || 0) < 2 * 3600e3) continue;
    state.alerted[key] = now;
    const coin = row.symbol.replace(/USDT$|USDC$/, '');
    let brainLine = '';
    if (MAJORS.has(row.symbol)) {
      const dec = DRY ? { mode: 'VOLATILE_PAUSE', pauseMinutes: 60, engine: 'dry', reasonMm: 'dry-run' }
        : await aiBrainTechDecision({ symbol: row.symbol, chPct: hit.ch, window: hit.window, price });
      if (!DRY) writeTechMode({ ...dec, symbol: row.symbol, chPct: hit.ch, window: hit.window,
        at: now, until: dec.mode === 'VOLATILE_PAUSE' ? now + dec.pauseMinutes * 60e3 : now });
      brainLine = `\n🧠 AI Brain Tech: ${dec.mode}${dec.mode === 'VOLATILE_PAUSE' ? ` (Paper entry အသစ် ${dec.pauseMinutes} မိနစ် ရပ်)` : ''} — ${dec.reasonMm}`;
      log('ai-brain tech', dec.mode, dec.engine);
    }
    const text = `${hit.ch > 0 ? '🚀' : '🔻'} ${coin} ရုတ်တရပ် ${hit.ch > 0 ? 'ထိုးတက်' : 'ထိုးကျ'}ပါတယ်\n` +
      `${hit.window} အတွင်း ${hit.ch > 0 ? '+' : ''}${hit.ch.toFixed(2)}% · လက်ရှိဈေး ${price}` + brainLine + `\n` +
      `Position ရှိရင် Binance app မှာ ကိုယ်တိုင် စစ်ပါ။ အမြတ်အာမခံ မဟုတ်ပါ။`;
    log('spike', row.symbol, hit.window, hit.ch.toFixed(2) + '%', price);
    // Owner 2026-12-30: spike alerts to Telegram OFF (spam). Chart banner + AI Brain tech-switch only.
    if (DRY) console.log('[dry]', text);
  }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(state));
  console.log('spike-watch ok', syms.length, 'symbols');
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
