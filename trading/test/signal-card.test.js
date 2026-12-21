import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReadySignal, squareSignalText, postBinanceSquare, signalCardSvg } from '../src/signal-card.js';

const ready = { status: 'READY', symbol: 'DOGEUSDT', side: 'long', entry: 0.046, sl: 0.044, tp1: 0.049, tp2: 0.0511, why: 'bottom reversal', at: Date.UTC(2026, 11, 21, 8, 30) };

test('short READY-only signal with Entry/SL/TP/why/profit%', () => {
  const text = formatReadySignal(ready);
  assert.match(text, /DOGE LONG/);
  assert.match(text, /Entry: 0\.046/);
  assert.match(text, /SL: 0\.044/);
  assert.match(text, /TP1: 0\.049 \(\+6\.5%\)/);
  assert.match(text, /TP2: 0\.0511 \(\+11\.1%\)/);
  assert.match(text, /ဘာကြောင့်ဝင်: bottom reversal/);
  assert.match(text, /အာမခံမဟုတ်/);
  assert.match(text, /Paper only/);
  assert.equal(formatReadySignal({ ...ready, status: 'WATCH' }), null);
  assert.equal(formatReadySignal({ ...ready, status: 'NO_TRADE' }), null);
  assert.equal(formatReadySignal({ ...ready, tp1: null }), null);
});

test('breakout signal shows 10-candle exit trigger, not fake TP', () => {
  const text = formatReadySignal({ ...ready, symbol: 'BTCUSDT', entry: 47000, sl: 45500, tp1: null, tp2: null, exitTrigger: 45530 });
  assert.match(text, /10-candle exit trigger: 45,530/);
  assert.doesNotMatch(text, /TP1:/);
});

test('Binance Square mirror post uses env key header, no secret in text', async () => {
  let seen;
  const id = await postBinanceSquare(formatReadySignal(ready), {
    apiKey: 'test-key',
    fetchImpl: async (url, opts) => { seen = { url, opts }; return { status: 200, json: async () => ({ success: true, data: { id: 123 } }) }; },
  });
  assert.equal(id, 123);
  assert.match(seen.url, /binance\.com\/bapi\/composite/);
  assert.equal(seen.opts.headers['X-Square-OpenAPI-Key'], 'test-key');
  assert.doesNotMatch(seen.opts.body, /test-key/);
  assert.match(squareSignalText('x'), /#ZBOT #Crypto/);
  assert.equal(await postBinanceSquare('x', { apiKey: '' }), null);
});

test('premium signal card svg is dark/gold and complete', () => {
  const svg = signalCardSvg(ready);
  assert.match(svg, /#0b0e13/);
  assert.match(svg, /#f0b90b/);
  assert.match(svg, /ZBOT SIGNAL · DOGE LONG/);
  assert.match(svg, /Risk 0\.5% · Leverage 1x · READY only/);
});
