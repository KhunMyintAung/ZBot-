// Post the 15m Ghost Candle predictions to Telegram every 15 minutes.
// Run by the zbot-ghost systemd timer on the VPS (see deploy/). Deduped by
// predicted candle time in state/ghost-telegram.json: one post per candle,
// an uncertain send is never resent. Analysis only, never an order.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Binance } from './binance.js';
import { ghostCandles, GHOST_SYMBOLS } from './ghost-candle.js';
import { loadConfig, STATE_DIR } from './config.js';
import { mmtTime, priceStr } from './plain.js';

const icon = (bias) => (bias === 'Bullish' ? '🟢' : bias === 'Bearish' ? '🔴' : '⚪');

export function formatGhostTelegram(preds) {
  const first = Object.values(preds)[0];
  const at = first.predicted_candle.time * 1000;
  const lines = [`👻 Ghost Candle 15m — ${mmtTime(at)}`, ''];
  for (const symbol of GHOST_SYMBOLS) {
    const p = preds[symbol];
    if (!p) continue;
    const c = p.predicted_candle;
    lines.push(`${icon(p.bias)} ${symbol.replace('USDT', '')} ${p.bias} ${p.confidence}%`);
    lines.push(`O ${priceStr(c.open)} · H ${priceStr(c.high)} · L ${priceStr(c.low)} · C ${priceStr(c.close)}`);
  }
  lines.push('', 'နောက် 15m candle ခန့်မှန်းချက်သက်သက်ပါ၊ trade signal မဟုတ်၊ အမြတ်အာမခံမဟုတ်။');
  return lines.join('\n');
}

export async function postGhostTelegram(cfg, { fetchImpl = fetch, stateFile = path.join(STATE_DIR, 'ghost-telegram.json') } = {}) {
  const ex = new Binance({ ...cfg, market: 'futures', mode: 'paper' });
  const preds = await ghostCandles(ex, GHOST_SYMBOLS);
  const candleTime = Object.values(preds)[0].predicted_candle.time;
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  if (prev.candleTime === candleTime) return { skipped: true, candleTime };
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const chatId = (process.env.TELEGRAM_GROUP_ID ?? '').trim();
  if (!token || !chatId) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_GROUP_ID missing in .env');
  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: formatGhostTelegram(preds), disable_web_page_preview: true }),
  });
  const body = await res.json().catch(() => null);
  if (!body?.ok) throw new Error(`Telegram ghost post failed: ${body?.description ?? res.status}`);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile, JSON.stringify({ candleTime, messageId: body.result.message_id, at: new Date().toISOString() }), { mode: 0o600 });
  return { skipped: false, candleTime, messageId: body.result.message_id };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  postGhostTelegram(loadConfig({}))
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
