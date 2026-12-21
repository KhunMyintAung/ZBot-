// Short READY-only signal format shared by Telegram (premium image card +
// caption) and Binance Square (text mirror). Paper only; no live orders.
import { priceStr, mmtTime } from './plain.js';

const pct = (v, entry, side) => {
  const raw = ((v - entry) / entry) * 100 * (String(side).toLowerCase() === 'short' ? -1 : 1);
  return `${raw >= 0 ? '+' : ''}${raw.toFixed(1)}%`;
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Returns null unless READY with complete Entry/SL/TP levels: WATCH and
// NO_TRADE never produce a public alert.
export function formatReadySignal({ status, symbol, side, entry, sl, tp1, tp2, exitTrigger = null, why = '', at = Date.now() }) {
  if (status !== 'READY' || ![entry, sl].every(Number.isFinite) || (exitTrigger == null && !Number.isFinite(tp1))) return null;
  const coin = String(symbol).replace(/(USDT|USDC)$/, '');
  const dir = String(side).toUpperCase();
  const tpLines = exitTrigger != null
    ? [`🎯 10-candle exit trigger: ${priceStr(exitTrigger)}`]
    : [`🎯 TP1: ${priceStr(tp1)} (${pct(tp1, entry, side)})`,
       ...(Number.isFinite(tp2) ? [`🎯 TP2: ${priceStr(tp2)} (${pct(tp2, entry, side)})`] : [])];
  const profit = exitTrigger != null ? '10-candle exit အထိ scenario'
    : `TP1 ${pct(tp1, entry, side)}${Number.isFinite(tp2) ? ` / TP2 ${pct(tp2, entry, side)}` : ''} scenario`;
  return [
    `🟢 ZBOT SIGNAL · ${coin} ${dir}`,
    `📍 Entry: ${priceStr(entry)}`,
    `🛑 SL: ${priceStr(sl)}`,
    ...tpLines,
    why ? `❓ ဘာကြောင့်ဝင်: ${why}` : null,
    `💰 အမြတ်ရနိုင်ခြေ: ${profit} (အာမခံမဟုတ်)`,
    `🛡️ Risk 0.5% · Leverage 1x · Paper only`,
    `🕐 ${mmtTime(at)}`,
  ].filter(Boolean).join('\n');
}

// Binance Square rejects posts with too many coin tags: keep the text mirror
// short and tag-free apart from hashtags.
export function squareSignalText(signalText) {
  return signalText ? `${signalText}\n#ZBOT #Crypto` : null;
}

export async function postBinanceSquare(text, { apiKey = process.env.BINANCE_SQUARE_API_KEY, fetchImpl = fetch } = {}) {
  if (!text || !apiKey) return null;
  const res = await fetchImpl('https://www.binance.com/bapi/composite/v1/public/pgc/openApi/content/add', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Square-OpenAPI-Key': apiKey, clienttype: 'binanceSkill' },
    body: JSON.stringify({ bodyTextOnly: squareSignalText(text) }),
  });
  const data = await res.json().catch(() => null);
  if (!data?.success) throw new Error(`Binance Square post failed: ${data?.code ?? res.status} ${data?.message ?? ''}`.trim());
  return data.data?.id ?? null;
}

// Premium dark/gold Telegram card (SVG source; render to PNG before sendPhoto).
export function signalCardSvg({ symbol, side, entry, sl, tp1, tp2, exitTrigger = null, why = '' }) {
  const coin = esc(String(symbol).replace(/(USDT|USDC)$/, ''));
  const rows = [
    ['Entry', priceStr(entry)], ['SL', priceStr(sl)],
    exitTrigger != null ? ['10-candle exit', priceStr(exitTrigger)] : ['TP1 / TP2', `${priceStr(tp1)} / ${priceStr(tp2)}`],
    ['Why', why || 'READY setup'], ['Profit', 'scenario, not guarantee'],
  ];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
<rect width="1200" height="675" fill="#0b0e13"/><rect x="40" y="40" width="1120" height="595" rx="32" fill="#12161f" stroke="#f0b90b" stroke-width="3"/>
<text x="80" y="125" font-family="sans-serif" font-size="54" font-weight="bold" fill="#f0b90b">ZBOT SIGNAL · ${coin} ${esc(String(side).toUpperCase())}</text>
<text x="80" y="180" font-family="sans-serif" font-size="32" fill="#e6ebf2">Premium · Paper Only</text>
${rows.map(([k, v], i) => `<text x="80" y="${270 + i * 62}" font-family="sans-serif" font-size="30" font-weight="bold" fill="#8a94a6">${esc(k)}</text><text x="380" y="${270 + i * 62}" font-family="sans-serif" font-size="30" fill="#e6ebf2">${esc(v)}</text>`).join('\n')}
<text x="80" y="600" font-family="sans-serif" font-size="28" font-weight="bold" fill="#16c784">Risk 0.5% · Leverage 1x · READY only</text></svg>`;
}
