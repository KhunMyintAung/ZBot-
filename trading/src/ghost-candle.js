// Ghost Candle: predict the NEXT 15m candle for ZEC/SOL/HYPE/BNB.
// Analysis only — never places orders. Deterministic quant scoring of market
// structure, EMA/RSI/ATR and volume; buildGhostPrompt() also produces the
// exact LLM prompt template so an AI second opinion can be validated with
// validateGhostPrediction() before anyone trusts it.
import { ema, rsi, atr } from './indicators.js';

export const GHOST_SYMBOLS = ['ZECUSDT', 'WLDUSDT']; // owner: Zcash + WLD only
export const GHOST_INTERVAL_MS = 60 * 60 * 1000;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v, d = 4) => Number(v.toFixed(d));

function features(candles) {
  const c = candles.map((k) => k.c), h = candles.map((k) => k.h),
    l = candles.map((k) => k.l), v = candles.map((k) => k.v);
  const last = candles.at(-1);
  const atr14 = atr(h, l, c, 14).at(-1) || (last.h - last.l) || last.c * 0.005;
  const ema9 = ema(c, 9).at(-1), ema21 = ema(c, 21).at(-1);
  const ema21Prev = ema(c.slice(0, -4), 21).at(-1);
  const rsi14 = rsi(c, 14).at(-1);
  const range20 = candles.slice(-21, -1);
  const hi20 = Math.max(...range20.map((k) => k.h));
  const lo20 = Math.min(...range20.map((k) => k.l));
  const avgVol = v.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
  const volRatio = avgVol > 0 ? last.v / avgVol : 1;
  // Structure: compare the last 10 candles with the 10 before them.
  const recent = candles.slice(-10), prior = candles.slice(-20, -10);
  const hh = Math.max(...recent.map((k) => k.h)) > Math.max(...prior.map((k) => k.h));
  const hl = Math.min(...recent.map((k) => k.l)) > Math.min(...prior.map((k) => k.l));
  const lh = Math.max(...recent.map((k) => k.h)) < Math.max(...prior.map((k) => k.h));
  const ll = Math.min(...recent.map((k) => k.l)) < Math.min(...prior.map((k) => k.l));
  const mom4 = (last.c - candles.at(-5).c) / atr14;
  const mom12 = (last.c - candles.at(-13).c) / atr14;
  const body = last.c - last.o;
  const upperWick = last.h - Math.max(last.o, last.c);
  const lowerWick = Math.min(last.o, last.c) - last.l;
  return { last, atr14, ema9, ema21, ema21Prev, rsi14, hi20, lo20, volRatio, hh, hl, lh, ll, mom4, mom12, body, upperWick, lowerWick };
}

export function predictGhostCandle(candles, lesson = {}, intervalMs = GHOST_INTERVAL_MS) {
  if (!Array.isArray(candles) || candles.length < 50) throw new Error('Ghost candle needs at least 50 closed 15m candles');
  const ks = candles.slice(-50);
  const f = features(ks);
  let score = 0;
  score += clamp(((f.ema9 - f.ema21) / f.atr14) * 18, -22, 22);          // EMA alignment
  score += clamp(((f.ema21 - f.ema21Prev) / f.atr14) * 12, -12, 12);     // EMA21 slope
  score += clamp(f.mom4 * 7, -16, 16) + clamp(f.mom12 * 4, -12, 12);      // momentum
  if (f.hh && f.hl) score += 12; else if (f.lh && f.ll) score -= 12;      // structure HH/HL vs LH/LL
  else if (f.hl) score += 5; else if (f.lh) score -= 5;
  if (f.last.c > f.hi20) score += f.volRatio >= 1 ? 12 : 4;              // breakout, volume confirms
  if (f.last.c < f.lo20) score -= f.volRatio >= 1 ? 12 : 4;
  if (Number.isFinite(f.rsi14)) {
    if (f.rsi14 > 72) score -= 8; else if (f.rsi14 < 28) score += 8;      // exhaustion fade
    else score += clamp((f.rsi14 - 50) * 0.25, -6, 6);
  }
  if (f.lowerWick > Math.abs(f.body) * 1.5 && f.lowerWick > f.atr14 * 0.35) score += 7;  // rejection low
  if (f.upperWick > Math.abs(f.body) * 1.5 && f.upperWick > f.atr14 * 0.35) score -= 7;  // rejection high
  score = clamp(score, -100, 100);

  const bias = score >= 12 ? 'Bullish' : score <= -12 ? 'Bearish' : 'Neutral';
  const open = f.last.c;
  const move = (score / 100) * 0.55 * f.atr14 * clamp(lesson.moveFactor ?? 1, 0.5, 1.5);
  const close = open + move;
  const wickUp = f.atr14 * (bias === 'Bullish' ? 0.22 : 0.34);
  const wickDn = f.atr14 * (bias === 'Bearish' ? 0.22 : 0.34);
  const high = Math.max(open, close) + wickUp;
  const low = Math.min(open, close) - wickDn;
  // Next-candle direction is close to a coin flip; keep confidence honest.
  const confidence = Math.round(clamp(50 + Math.abs(score) * 0.32 + (f.volRatio >= 1.2 ? 3 : 0) + clamp(lesson.confidenceAdj ?? 0, -10, 10), 45, 78));
  const structure = f.hh && f.hl ? 'HH/HL uptrend' : f.lh && f.ll ? 'LH/LL downtrend' : 'range/consolidation';
  const reason = `${structure}, EMA9 ${f.ema9 >= f.ema21 ? 'above' : 'below'} EMA21, RSI ${round(f.rsi14, 1)}, ` +
    `volume ${round(f.volRatio, 2)}x avg, 20-candle range ${round(f.lo20)}-${round(f.hi20)}; ` +
    `predicted move capped at a fraction of ATR ${round(f.atr14)}.`;
  return {
    predicted_candle: {
      time: Math.floor((f.last.t + intervalMs) / 1000),
      open: round(open), high: round(high), low: round(low), close: round(close),
    },
    bias, confidence, reason,
  };
}

// Enforce the mathematical validity rules on any (e.g. LLM) prediction.
export function validateGhostPrediction(pred, candlesOrLast) {
  const p = pred?.predicted_candle;
  if (!p || ![p.time, p.open, p.high, p.low, p.close].every(Number.isFinite)) throw new Error('Invalid ghost candle numbers');
  if (!['Bullish', 'Bearish', 'Neutral'].includes(pred.bias)) throw new Error('Invalid ghost bias');
  const candles = Array.isArray(candlesOrLast) ? candlesOrLast : null;
  const lastCandle = candles ? candles.at(-1) : candlesOrLast;
  const open = lastCandle.c;
  let close = p.close;
  let high = Math.max(p.high, open, close);
  let low = Math.min(p.low, open, close);
  let bias = pred.bias;
  if (candles?.length >= 15) {
    const f = features(candles.slice(-50));
    // No Neutral default unless last 5 candles range < 0.5 * ATR.
    const last5 = candles.slice(-5);
    const range5 = Math.max(...last5.map((k) => k.h)) - Math.min(...last5.map((k) => k.l));
    if (bias === 'Neutral' && range5 >= 0.5 * f.atr14) {
      bias = close >= open ? 'Bullish' : 'Bearish';
      if (close === open) close = open + (f.ema9 >= f.ema21 ? 1 : -1) * 0.1 * f.atr14;
    }
    // Total wick range strictly between 0.6 * ATR and 1.5 * ATR.
    const range = high - low, minR = 0.6 * f.atr14, maxR = 1.5 * f.atr14;
    if (range > maxR) {
      const mid = (high + low) / 2;
      high = Math.max(mid + maxR / 2, open, close);
      low = Math.min(mid - maxR / 2, open, close);
      if (high - low > maxR) { // body itself too big: pull close in
        close = open + Math.sign(close - open || 1) * Math.min(Math.abs(close - open), maxR * 0.8);
        high = Math.max(open, close) + (maxR - Math.abs(close - open)) / 2;
        low = Math.min(open, close) - (maxR - Math.abs(close - open)) / 2;
      }
    } else if (range < minR) {
      const grow = (minR - range) / 2;
      high += grow; low -= grow;
    }
  }
  return {
    predicted_candle: {
      time: Math.floor((lastCandle.t + GHOST_INTERVAL_MS) / 1000),
      open: round(open),
      high: round(high),
      low: round(low),
      close: round(close),
    },
    bias,
    confidence: Math.round(clamp(Number(pred.confidence) || 50, 0, 100)),
    reason: String(pred.reason ?? '').slice(0, 300),
  };
}

export function buildGhostPrompt(symbol, candles, lesson = {}, intervalMs = GHOST_INTERVAL_MS) {
  const tfLabel = intervalMs >= 3600000 ? '1-hour (1H)' : '15-minute (15m)';
  const ks = candles.slice(-50);
  const f = features(ks);
  const rows = ks.map((k) => [Math.floor(k.t / 1000), k.o, k.h, k.l, k.c, k.v]);
  return `You are an expert quantitative crypto & perpetual futures technical analyst.
Your task is to analyze the provided ${tfLabel} OHLCV candlestick history and predict the most probable NEXT ${tfLabel} candlestick (Ghost Candle).

Strict Analysis Rules:
1. Evaluate market structure: trend direction, higher highs/lows, consolidation ranges, and breakout or retest attempts.
2. Identify key chart patterns (e.g., W pattern / Double Bottom, neckline resistance, long rejection wicks as liquidity zones rather than exact lines).
3. Analyze volume behavior relative to recent average volume (e.g., rising volume on breakout vs. low volume fakeout).
4. Ensure mathematical validity of the predicted candle:
   - \`high\` MUST be >= max(\`open\`, \`close\`)
   - \`low\` MUST be <= min(\`open\`, \`close\`)
   - \`open\` should be equal to or very close to the previous candle's \`close\`
   - Keep the candle body and wick range realistic based on recent 1H volatility (ATR).
5. Do NOT default to Neutral unless the last 5 candles have a range smaller than 0.5 * ATR.
6. Learn from your recent graded predictions for this symbol (below the data). If the same bias missed repeatedly, do NOT repeat it without fresh confirming evidence (new volume delta + EMA cross + level rejection). In a ranging market, expect mean reversion toward EMA21/support-resistance midpoint instead of trend continuation. If RSI is oversold (<35) near support, a Bearish call needs a fresh breakdown close, not just downtrend context; likewise Bullish into overbought resistance needs a fresh breakout close.
7. For your predicted_candle:
   - Strictly keep the total wick range (high - low) between 0.6 * ATR and 1.5 * ATR.
   - Base your direction (Bullish/Bearish) on volume delta, EMA 9/21 cross, and whether price is rejecting recent support or resistance.

Output Format:
Return ONLY a valid JSON object matching this exact schema. Do not include markdown code fences, backticks, or extra text.

{
  "predicted_candle": {
    "time": <number: unix timestamp in seconds of the next 1H candle>,
    "open": <number>,
    "high": <number>,
    "low": <number>,
    "close": <number>
  },
  "bias": "<Bullish | Bearish | Neutral>",
  "confidence": <integer between 0 and 100>,
  "reason": "<concise 1-2 sentence technical explanation citing key levels, volume, or pattern>"
}

Analyze the following 1H candlestick data for ${symbol}.

Current Last Candle Timestamp (Unix seconds): ${Math.floor(f.last.t / 1000)}
Target Next Candle Timestamp (Unix seconds): ${Math.floor((f.last.t + intervalMs) / 1000)}
Current Close Price: ${f.last.c}

Optional Indicators:
- Recent 14-period ATR (Volatility): ${round(f.atr14, 6)}
- RSI (14): ${round(f.rsi14, 2)}
- EMA 9 / EMA 21: ${round(f.ema9, 6)} / ${round(f.ema21, 6)}

Last 50 Candles (JSON array of [time, open, high, low, close, volume]):
${JSON.stringify(rows)}

Predict the next 15-minute Ghost Candle and return the JSON response only.`;
}

// Fetch last 50 closed 15m candles per symbol (public data, paper-safe)
// and return { SYMBOL: prediction }.
export async function ghostCandles(exchange, symbols = GHOST_SYMBOLS, lessons = {}) {
  const out = {};
  for (const symbol of symbols) {
    const ks = await exchange.closedKlines(symbol, '1h', 60);
    out[symbol] = predictGhostCandle(ks.slice(-50), lessons[symbol]);
  }
  return out;
}

// Pattern + levels (ported from owner's live-pattern-chart.html).
export function detectPattern(view) {
  const highs = [], lows = [];
  for (let i = 2; i < view.length - 2; i++) {
    const h = view[i].h, l = view[i].l;
    if (h >= view[i-1].h && h >= view[i-2].h && h >= view[i+1].h && h >= view[i+2].h) highs.push({ i, p: h });
    if (l <= view[i-1].l && l <= view[i-2].l && l <= view[i+1].l && l <= view[i+2].l) lows.push({ i, p: l });
  }
  let atr = 0;
  for (let i = Math.max(1, view.length - 14); i < view.length; i++)
    atr += Math.max(view[i].h - view[i].l, Math.abs(view[i].h - view[i-1].c), Math.abs(view[i].l - view[i-1].c));
  atr /= 14;
  const tol = Math.max(atr * 0.45, view.at(-1).c * 0.0025);
  const near = (a, b, t) => Math.abs(a - b) <= t;
  const found = [];
  if (lows.length >= 2) { const a = lows.at(-2), b = lows.at(-1);
    if (near(a.p, b.p, tol) && b.i - a.i >= 3) found.push({ name: 'Double Bottom', kind: 'bull' }); }
  if (highs.length >= 2) { const a = highs.at(-2), b = highs.at(-1);
    if (near(a.p, b.p, tol) && b.i - a.i >= 3) found.push({ name: 'Double Top', kind: 'bear' }); }
  if (lows.length >= 3) { const a = lows.at(-3), b = lows.at(-2), c = lows.at(-1);
    if (b.p < a.p - tol && b.p < c.p - tol && near(a.p, c.p, tol * 1.4)) found.push({ name: 'Inverse Head & Shoulders', kind: 'bull' }); }
  if (highs.length >= 3) { const a = highs.at(-3), b = highs.at(-2), c = highs.at(-1);
    if (b.p > a.p + tol && b.p > c.p + tol && near(a.p, c.p, tol * 1.4)) found.push({ name: 'Head & Shoulders', kind: 'bear' }); }
  if (highs.length >= 2 && lows.length >= 2) {
    const h1 = highs.at(-2), h2 = highs.at(-1), l1 = lows.at(-2), l2 = lows.at(-1);
    if (near(h1.p, h2.p, tol) && l2.p > l1.p + tol * 0.4) found.push({ name: 'Ascending Triangle', kind: 'bull' });
    else if (near(l1.p, l2.p, tol) && h2.p < h1.p - tol * 0.4) found.push({ name: 'Descending Triangle', kind: 'bear' });
    else if (h2.p < h1.p && l2.p > l1.p) found.push({ name: 'Symmetrical Triangle', kind: 'neutral' });
    if (h2.p > h1.p && l2.p > l1.p) found.push({ name: 'Higher High / Higher Low', kind: 'bull' });
    if (h2.p < h1.p && l2.p < l1.p) found.push({ name: 'Lower High / Lower Low', kind: 'bear' });
  }
  const rank = { 'Inverse Head & Shoulders': 5, 'Head & Shoulders': 5, 'Double Bottom': 4, 'Double Top': 4, 'Ascending Triangle': 3, 'Descending Triangle': 3, 'Symmetrical Triangle': 2, 'Higher High / Higher Low': 1, 'Lower High / Lower Low': 1 };
  found.sort((a, b) => (rank[b.name] || 0) - (rank[a.name] || 0));
  return {
    pattern: found[0]?.name ?? 'No clear pattern',
    resistance: (() => { const px = view.at(-1).c; const above = highs.map((x) => x.p).filter((v) => v > px); return above.length ? Math.min(...above) : Math.max(...view.slice(-20).map((c) => c.h)); })(),
    support: (() => { const px = view.at(-1).c; const below = lows.map((x) => x.p).filter((v) => v < px); return below.length ? Math.max(...below) : Math.min(...view.slice(-20).map((c) => c.l)); })(),
  };
}
