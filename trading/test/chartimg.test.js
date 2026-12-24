import test from 'node:test';
import assert from 'node:assert/strict';
import { Resvg } from '@resvg/resvg-js';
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

test('renders Paper signal charts with near and far prices without drawing off-canvas levels', () => {
  const t0 = Date.UTC(2026, 10, 1);
  const candles = Array.from({ length: 120 }, (_, i) => ({
    t: t0 + i * 4 * 3600e3, o: 74000 + i, h: 74200 + i, l: 73800 + i, c: 74040 + i,
    e20: 74020 + i, e50: 73990 + i, e200: 73850 + i,
  }));
  const chart = {
    symbol: 'BTCUSDT', interval: '4h', strategy: 'combo', candles, events: [], trades: [],
    now: { trend: 'up', gapPct: 0.05, nextBarAt: t0 + 120 * 4 * 3600e3 },
  };
  const pngSignature = '89504e470d0a1a0a';
  const render = (svg) => new Resvg(svg, { font: { loadSystemFonts: true, defaultFontFamily: 'DejaVu Sans' } }).render().asPng();

  const near = chartSvg({ ...chart, signal: { side: 'long', entry: 74080, sl: 73900, tps: [['TP', 74250]] } });
  assert.match(near, /stroke="#3f82f5" stroke-width="2"\/>/);
  assert.doesNotMatch(near, /Outside chart range/);
  assert.equal(render(near).subarray(0, 8).toString('hex'), pngSignature);

  for (const entry of [100, 1e12]) {
    const signal = { side: 'long', entry, sl: entry * 0.98, tps: [['TP', entry * 1.04]] };
    const far = chartSvg({ ...chart, signal });
    assert.match(far, /Outside chart range: Entry · SL · TP/);
    assert.doesNotMatch(far, /stroke="#3f82f5" stroke-width="2"\/>/);
    assert.equal(render(far).subarray(0, 8).toString('hex'), pngSignature);
  }

  const open = chartSvg({ ...chart, position: { entry: 100, sl: 98 } });
  assert.match(open, /Outside chart range: Bot entry 100\.000 · Bot SL 98\.000/);
  assert.equal(render(open).subarray(0, 8).toString('hex'), pngSignature);
});
