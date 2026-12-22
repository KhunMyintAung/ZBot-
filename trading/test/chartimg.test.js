import test from 'node:test';
import assert from 'node:assert/strict';
import { chartSvg } from '../src/chartimg.js';

test('breakout sentinel TP does not crush chart scale', () => {
  const t0 = Date.UTC(2026, 11, 1);
  const candles = Array.from({ length: 120 }, (_, i) => ({
    t: t0 + i * 4 * 3600e3, o: 45000 + i, h: 45200 + i, l: 44800 + i, c: 45050 + i,
    e20: 44900 + i, e50: 45100 + i, e200: 46000,
  }));
  const svg = chartSvg({
    symbol: 'BTCUSDT', interval: '4h', strategy: 'breakout4h', candles, events: [],
    trades: [{ side: 'short', entryT: t0, entry: 45100, sl: 45500, tp: -50000, exitT: null, exit: 45169, R: -0.2, path: [[t0, 45500]] }],
    now: { trend: 'down', gapPct: -0.81, nextBarAt: t0 + 120 * 4 * 3600e3 },
  });
  assert.match(svg, /Donchian-20 breakout/);
  assert.doesNotMatch(svg, /-50,?000/);
  assert.doesNotMatch(svg, /150,000/);
});
