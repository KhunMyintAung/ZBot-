import test from 'node:test';
import assert from 'node:assert';
import { spikeCheck } from '../src/spike-watch.js';
import { readTechMode, writeTechMode } from '../src/tech-mode.js';
test('spike thresholds', () => {
  const now = Date.now();
  assert.equal(spikeCheck([[now-6*60e3,100]], 'BTCUSDT', 102.5, now).window, '5m');
  assert.equal(spikeCheck([[now-6*60e3,100]], 'SPXUSDT', 102.5, now), null);
  assert.equal(spikeCheck([[now-6*60e3,100]], 'SPXUSDT', 104, now), null);
  assert.equal(spikeCheck([[now-6*60e3,100]], 'SPXUSDT', 106, now).window, '5m');
  assert.equal(spikeCheck([[now-16*60e3,100],[now-6*60e3,95]], 'SPXUSDT', 93, now).window, '15m');
});
test('tech mode pause expiry', () => {
  writeTechMode({ mode: 'VOLATILE_PAUSE', until: Date.now() + 60e3, reasonMm: 't' });
  assert.equal(readTechMode().mode, 'VOLATILE_PAUSE');
  writeTechMode({ mode: 'VOLATILE_PAUSE', until: Date.now() - 1 });
  assert.equal(readTechMode().mode, 'NORMAL');
});
