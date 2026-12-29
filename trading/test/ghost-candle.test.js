import test from 'node:test';
import assert from 'node:assert/strict';
import { predictGhostCandle, validateGhostPrediction, buildGhostPrompt, GHOST_SYMBOLS } from '../src/ghost-candle.js';

const candles = (drift = 0.4) => Array.from({ length: 50 }, (_, i) => {
  const c = 100 + i * drift + Math.sin(i / 3);
  return { t: 1700000000000 + i * 900000, o: c - drift / 2, h: c + 0.8, l: c - 0.8, c, v: 1000 + i * 10 };
});

test('ghost symbols are ZEC/SOL/HYPE/BNB', () => {
  assert.deepEqual(GHOST_SYMBOLS, ['ZECUSDT', 'SOLUSDT', 'HYPEUSDT', 'BNBUSDT']);
});

test('uptrend ghost candle is mathematically valid', () => {
  const ks = candles(0.4);
  const p = predictGhostCandle(ks);
  assert.equal(p.bias, 'Bullish');
  assert.ok(Math.abs(p.predicted_candle.open - ks.at(-1).c) < 0.001);
  assert.ok(p.predicted_candle.high >= Math.max(p.predicted_candle.open, p.predicted_candle.close));
  assert.ok(p.predicted_candle.low <= Math.min(p.predicted_candle.open, p.predicted_candle.close));
  assert.equal(p.predicted_candle.time, Math.floor((ks.at(-1).t + 900000) / 1000));
  assert.ok(p.confidence >= 50 && p.confidence <= 78);
});

test('downtrend ghost candle is bearish', () => {
  assert.equal(predictGhostCandle(candles(-0.4)).bias, 'Bearish');
});

test('validator repairs invalid LLM candle math', () => {
  const ks = candles();
  const p = validateGhostPrediction({
    predicted_candle: { time: 1, open: 1, high: 1, low: 999, close: ks.at(-1).c + 1 },
    bias: 'Bullish', confidence: 140, reason: 'x',
  }, ks.at(-1));
  assert.ok(Math.abs(p.predicted_candle.open - ks.at(-1).c) < 0.001);
  assert.ok(p.predicted_candle.high >= p.predicted_candle.close);
  assert.ok(p.predicted_candle.low <= p.predicted_candle.open);
  assert.equal(p.confidence, 100);
});

test('prompt carries symbol, indicators and 50 candles', () => {
  const prompt = buildGhostPrompt('ZECUSDT', candles());
  assert.match(prompt, /for ZECUSDT/);
  assert.match(prompt, /ATR/);
  assert.match(prompt, /Ghost Candle and return the JSON response only/);
});

import { formatGhostTelegram } from '../src/ghost-telegram.js';
test('telegram format lists all four coins with disclaimer', () => {
  const pred = predictGhostCandle(candles());
  const text = formatGhostTelegram(Object.fromEntries(GHOST_SYMBOLS.map((s) => [s, pred])));
  for (const coin of ['ZEC', 'SOL', 'HYPE', 'BNB']) assert.match(text, new RegExp(coin));
  assert.match(text, /Ghost Candle 15m/);
  assert.match(text, /trade signal မဟုတ်/);
});

import { gradeGhost, ghostLessons } from '../src/ghost-telegram.js';
test('grading compares prediction with the real candle', () => {
  const rec = { symbol: 'ZECUSDT', pred: { predicted_candle: { time: 1, open: 100, high: 102, low: 99, close: 101 }, bias: 'Bullish', confidence: 60 } };
  const g = gradeGhost(rec, { o: 100, h: 101.5, l: 99.5, c: 100.5 });
  assert.equal(g.hit, true);
  assert.equal(g.rangeCovered, true);
  assert.ok(g.closeErrPct < 0);
  const miss = gradeGhost(rec, { o: 100, h: 100.4, l: 98, c: 98.5 });
  assert.equal(miss.hit, false);
});
test('lesson scales move and confidence from graded history', () => {
  const recs = Array.from({ length: 10 }, () => gradeGhost(
    { symbol: 'SOLUSDT', pred: { predicted_candle: { time: 1, open: 100, high: 102, low: 99, close: 101 }, bias: 'Bullish', confidence: 60 } },
    { o: 100, h: 103, l: 99.5, c: 102 }));
  const lesson = ghostLessons(recs).SOLUSDT;
  assert.equal(lesson.samples, 10);
  assert.equal(lesson.hits, 10);
  assert.ok(lesson.moveFactor > 1);
  assert.ok(lesson.confidenceAdj > 0);
});
