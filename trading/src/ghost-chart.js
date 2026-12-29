// Ghost Candle live chart image: 2x2 panels (ZEC/SOL/HYPE/BNB), real 15m
// candles with the predicted next candle as a gold dashed candle at the
// right edge. English labels only (server has no Myanmar font).
import { Resvg } from '@resvg/resvg-js';
import { GHOST_SYMBOLS } from './ghost-candle.js';
import { ema } from './indicators.js';

const C = { bg: '#181a20', panel: '#1e2128', text: '#eaecef', text2: '#b7bdc6', muted: '#848e9c', grid: '#262b33', up: '#0ecb81', dn: '#f6465d', gold: '#f0b90b', e9: '#b88600', e21: '#d6338f' };
const FONT = 'DejaVu Sans, Arial, sans-serif';
const pf = (v) => (!Number.isFinite(v) ? '-' : v >= 1000 ? v.toLocaleString('en-US', { maximumFractionDigits: 1 }) : v >= 1 ? v.toFixed(3) : v.toFixed(5));
const hmMM = (t) => {
  const d = new Date(t + 6.5 * 3600e3);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
};

function panel(symbol, candles, pred, graded, x0, y0, W, H) {
  const o = [];
  const text = (x, y, s, { size = 15, fill = C.text2, anchor = 'start', weight = 400 } = {}) =>
    o.push(`<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${s}</text>`);
  o.push(`<rect x="${x0}" y="${y0}" width="${W}" height="${H}" rx="12" fill="${C.panel}"/>`);
  const g = pred.predicted_candle;
  const biasCol = pred.bias === 'Bullish' ? C.up : pred.bias === 'Bearish' ? C.dn : C.muted;
  text(x0 + 18, y0 + 34, symbol.replace('USDT', ''), { size: 26, fill: C.text, weight: 700 });
  text(x0 + 110, y0 + 34, `${pred.bias} ${pred.confidence}%`, { size: 20, fill: biasCol, weight: 700 });
  text(x0 + W - 18, y0 + 34, `Ghost C ${pf(g.close)}`, { size: 18, fill: C.gold, anchor: 'end', weight: 700 });
  const lastGraded = graded?.filter((r) => r.symbol === symbol).at(-1);
  if (lastGraded) {
    text(x0 + 18, y0 + 60, `Prev: pred ${pf(lastGraded.pred.predicted_candle.close)} -> actual ${pf(lastGraded.actual.c)} ${lastGraded.hit ? 'HIT' : 'MISS'}`,
      { size: 14, fill: lastGraded.hit ? C.up : C.dn });
  }
  const ks = candles.slice(-50);
  const closes = candles.map((k) => k.c);
  const e9 = ema(closes, 9), e21 = ema(closes, 21);
  const off = candles.length - ks.length;
  const m = { l: 16, r: 74, t: 76, b: 30 };
  const vals = ks.flatMap((k) => [k.h, k.l]).concat([g.high, g.low]);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
  const n = ks.length + 1;
  const step = (W - m.l - m.r) / n, bw = Math.max(2, Math.min(9, step * 0.68));
  const x = (i) => x0 + m.l + step * (i + 0.5);
  const y = (v) => y0 + m.t + (hi - v) / (hi - lo) * (H - m.t - m.b);
  for (let i = 0; i <= 3; i++) {
    const v = lo + (hi - lo) * i / 3;
    o.push(`<line x1="${x0 + m.l}" x2="${x0 + W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="${C.grid}"/>`);
    text(x0 + W - m.r + 6, y(v) + 5, pf(v), { size: 12, fill: C.muted });
  }
  ks.forEach((k, i) => {
    const col = k.c >= k.o ? C.up : C.dn, cx = x(i);
    o.push(`<line x1="${cx}" x2="${cx}" y1="${y(k.h)}" y2="${y(k.l)}" stroke="${col}"/>`);
    o.push(`<rect x="${cx - bw / 2}" y="${y(Math.max(k.o, k.c))}" width="${bw}" height="${Math.max(1, Math.abs(y(k.o) - y(k.c)))}" fill="${col}"/>`);
  });
  for (const [arr, col] of [[e9, C.e9], [e21, C.e21]]) {
    const pts = ks.map((k, i) => Number.isFinite(arr[off + i]) ? `${x(i).toFixed(1)},${y(arr[off + i]).toFixed(1)}` : null).filter(Boolean);
    if (pts.length > 1) o.push(`<path d="M${pts.join('L')}" fill="none" stroke="${col}" stroke-width="1.6"/>`);
  }
  const gx = x(ks.length), gUp = g.close >= g.open;
  o.push(`<line x1="${gx}" x2="${gx}" y1="${y(g.high)}" y2="${y(g.low)}" stroke="${C.gold}" stroke-width="2.5" stroke-dasharray="4 3"/>`);
  o.push(`<rect x="${gx - bw / 2 - 1.5}" y="${y(Math.max(g.open, g.close))}" width="${bw + 3}" height="${Math.max(3, Math.abs(y(g.open) - y(g.close)))}" fill="${gUp ? C.up : C.dn}" fill-opacity="0.15" stroke="${C.gold}" stroke-width="2.5" stroke-dasharray="5 3"/>`);
  text(gx, Math.max(y0 + m.t - 8, y(g.high) - 10), 'GHOST', { size: 13, fill: C.gold, anchor: 'middle', weight: 700 });
  text(x(0), y0 + H - 10, hmMM(ks[0].t), { size: 12, fill: C.muted });
  text(gx, y0 + H - 10, hmMM(g.time * 1000), { size: 12, fill: C.gold, anchor: 'middle', weight: 700 });
  return o.join('');
}

export function ghostChartSvg(preds, candlesBySymbol, graded = []) {
  const rows = Math.ceil(GHOST_SYMBOLS.length / 2);
  const W = 1280, H = rows === 1 ? 620 : 960, pw = (W - 36) / 2, ph = (H - 110) / rows;
  const first = Object.values(preds)[0];
  const o = [`<rect width="${W}" height="${H}" fill="${C.bg}"/>`];
  o.push(`<text x="24" y="44" font-family="${FONT}" font-size="30" font-weight="700" fill="${C.text}">Ghost Candle 15m — LIVE</text>`);
  o.push(`<text x="${W - 24}" y="44" font-family="${FONT}" font-size="20" fill="${C.gold}" text-anchor="end">${hmMM(first.predicted_candle.time * 1000)} MMT</text>`);
  GHOST_SYMBOLS.forEach((symbol, i) => {
    const x0 = 12 + (i % 2) * (pw + 12), y0 = 64 + Math.floor(i / 2) * (ph + 12);
    o.push(panel(symbol, candlesBySymbol[symbol], preds[symbol], graded, x0, y0, pw, ph));
  });
  o.push(`<text x="24" y="${H - 16}" font-family="${FONT}" font-size="15" fill="${C.muted}">Gold dashed = predicted next candle · EMA9/EMA21 · analysis only, not a signal, no profit guarantee</text>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${o.join('')}</svg>`;
}

export function ghostChartPng(preds, candlesBySymbol, graded = []) {
  const svg = ghostChartSvg(preds, candlesBySymbol, graded);
  return new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' }, fitTo: { mode: 'width', value: 1280 } }).render().asPng();
}
