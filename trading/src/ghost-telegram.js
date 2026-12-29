// Post the 15m Ghost Candle predictions to Telegram every 15 minutes,
// using LIVE Binance public data (VPS reaches it via the Singapore Outline
// proxy; GHOST_DATA_SOURCE=testnet overrides). Every prediction is recorded
// in state/ghost-history.json; when the real candle closes it is graded
// (direction hit, close error, range coverage) and the lesson adjusts the
// next prediction's move size and confidence per symbol. Run by the
// zbot-ghost systemd timer. Deduped by candle time; analysis only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Binance } from './binance.js';
import { GHOST_SYMBOLS } from './ghost-candle.js';
import { predictGhostAI } from './ghost-ai.js';
import { loadConfig, STATE_DIR } from './config.js';
import { mmtTime, priceStr } from './plain.js';
import { ghostChartPng } from './ghost-chart.js';

const icon = (bias) => (bias === 'Bullish' ? '🟢' : bias === 'Bearish' ? '🔴' : '⚪');
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Grade one recorded prediction against the real closed candle.
export function gradeGhost(record, actual) {
  const p = record.pred.predicted_candle;
  const predDir = Math.sign(p.close - p.open);
  const actualDir = Math.sign(actual.c - actual.o);
  return {
    ...record,
    actual: { o: actual.o, h: actual.h, l: actual.l, c: actual.c },
    hit: predDir !== 0 && predDir === actualDir,
    closeErrPct: Number((((actual.c - p.close) / p.close) * 100).toFixed(3)),
    rangeCovered: actual.h <= p.high && actual.l >= p.low,
    gradedAt: new Date().toISOString(),
  };
}

// Lesson per symbol from the last 40 graded predictions: scale the predicted
// move toward how far price really moved, and shift confidence by hit rate.
export function ghostLessons(records, tf = '15m') {
  const lessons = {};
  for (const symbol of GHOST_SYMBOLS) {
    const graded = records.filter((r) => r.symbol === symbol && r.actual && (r.tf ?? '15m') === tf).slice(-40);
    if (!graded.length) { lessons[symbol] = { samples: 0, hits: 0, moveFactor: 1, confidenceAdj: 0 }; continue; }
    const hits = graded.filter((r) => r.hit).length;
    const ratios = graded
      .map((r) => Math.abs(r.actual.c - r.actual.o) / Math.abs(r.pred.predicted_candle.close - r.pred.predicted_candle.open))
      .filter((x) => Number.isFinite(x) && x > 0);
    const moveFactor = ratios.length
      ? clamp(ratios.reduce((a, b) => a + b, 0) / ratios.length, 0.5, 1.5) : 1;
    const confidenceAdj = graded.length >= 8
      ? Math.round(clamp(((hits / graded.length) - 0.5) * 20, -10, 10)) : 0;
    lessons[symbol] = { samples: graded.length, hits, moveFactor: Number(moveFactor.toFixed(2)), confidenceAdj,
      recent: graded.slice(-6).map((r) => ({ bias: r.pred.bias, confidence: r.pred.confidence,
        predClose: r.pred.predicted_candle.close, actualClose: r.actual.c, hit: Boolean(r.hit) })) };
  }
  return lessons;
}

export function formatGhostTelegram(preds, { graded = [], lessons = {}, source = 'live' } = {}) {
  const first = Object.values(preds)[0];
  const at = first.predicted_candle.time * 1000;
  const lines = [`👻 Ghost Candle 1H (${source === 'live' ? 'Live data' : 'Testnet data'}) — ${mmtTime(at)}`, ''];
  for (const symbol of GHOST_SYMBOLS) {
    const p = preds[symbol];
    if (!p) continue;
    const c = p.predicted_candle;
    lines.push(`${icon(p.bias)} ${symbol.replace('USDT', '')} ${p.bias} ${p.confidence}%`);
    lines.push(`O ${priceStr(c.open)} · H ${priceStr(c.high)} · L ${priceStr(c.low)} · C ${priceStr(c.close)}`);
  }
  if (graded.length) {
    lines.push('', '📚 အရင် candle အဖြေ (သင်ခန်းစာ):');
    for (const r of graded) {
      const lesson = lessons[r.symbol];
      lines.push(`${r.hit ? '✅' : '❌'} ${r.symbol.replace('USDT', '')} ခန့်မှန်း C ${priceStr(r.pred.predicted_candle.close)} → အမှန် C ${priceStr(r.actual.c)}` +
        (lesson?.samples ? ` · မှန် ${lesson.hits}/${lesson.samples}` : ''));
    }
  }
  lines.push('', 'နောက် 1H candle ခန့်မှန်းချက်သက်သက်ပါ၊ trade signal မဟုတ်၊ အမြတ်အာမခံမဟုတ်။');
  return lines.join('\n');
}

export async function postGhostTelegram(cfg, {
  fetchImpl = fetch,
  stateFile = path.join(STATE_DIR, 'ghost-telegram.json'),
  historyFile = path.join(STATE_DIR, 'ghost-history.json'),
} = {}) {
  const source = (process.env.GHOST_DATA_SOURCE ?? 'live').toLowerCase() === 'testnet' ? 'testnet' : 'live';
  const ex = new Binance({ ...cfg, market: 'futures', mode: 'paper', paperDataSource: source });
  let history = { records: [] };
  try { history = JSON.parse(fs.readFileSync(historyFile, 'utf8')); } catch { /* first run */ }
  history.records ??= [];

  // Both timeframes: 15m every run, 1H on the hour. Telegram posts 1H only.
  const dueTfs = new Date().getUTCMinutes() < 15 ? ['15m', '1h'] : ['15m'];
  const candlesByTf = {};
  for (const tf of ['15m', '1h']) {
    candlesByTf[tf] = {};
    for (const symbol of GHOST_SYMBOLS) candlesByTf[tf][symbol] = await ex.closedKlines(symbol, tf, 60);
  }
  const candlesBySymbol = candlesByTf['1h'];
  const gradedNow = [];
  history.records = history.records.map((r) => {
    if (r.actual) return r;
    const actual = candlesByTf[r.tf ?? '15m']?.[r.symbol]?.find((k) => k.t === r.pred.predicted_candle.time * 1000);
    if (!actual) return r;
    const graded = gradeGhost(r, actual);
    gradedNow.push(graded);
    return graded;
  });
  const lessons = ghostLessons(history.records, '1h');
  const preds = {};
  for (const tf of dueTfs) {
    const tfLessons = ghostLessons(history.records, tf);
    const intervalMs = tf === '1h' ? 3600000 : 900000;
    for (const symbol of GHOST_SYMBOLS) {
      const pred = await predictGhostAI(symbol, candlesByTf[tf][symbol].slice(-50), tfLessons[symbol], fetch, intervalMs);
      if (tf === '1h') preds[symbol] = pred;
      else if (!history.records.some((r) => r.symbol === symbol && (r.tf ?? '15m') === tf && r.pred.predicted_candle.time === pred.predicted_candle.time))
        history.records.push({ symbol, tf, pred, source, at: new Date().toISOString() });
    }
  }
  if (!dueTfs.includes('1h')) {
    history.records = history.records.slice(-800);
    fs.mkdirSync(path.dirname(historyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(historyFile, JSON.stringify(history, null, 1), { mode: 0o600 });
    return { skipped: true, reason: '15m-recorded', graded: gradedNow.length };
  }
  const candleTime = Object.values(preds)[0].predicted_candle.time;
  let prev = {};
  try { prev = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first run */ }
  const saveHistory = () => {
    fs.mkdirSync(path.dirname(historyFile), { recursive: true, mode: 0o700 });
    history.records = history.records.slice(-800);
    fs.writeFileSync(historyFile, JSON.stringify(history, null, 1), { mode: 0o600 });
  };
  if (prev.candleTime === candleTime) { saveHistory(); return { skipped: true, candleTime, graded: gradedNow.length }; }

  // Owner: Telegram only when really sure. Predictions are still recorded and
  // graded every candle (lessons), but the post waits for high confidence.
  const minConf = Number(process.env.GHOST_TELEGRAM_MIN_CONF ?? 70);
  if (!Object.values(preds).some((p) => p.confidence >= minConf)) {
    for (const symbol of GHOST_SYMBOLS) {
      history.records.push({ symbol, tf: '1h', pred: preds[symbol], source, at: new Date().toISOString() });
    }
    saveHistory();
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(stateFile, JSON.stringify({ candleTime, skipped: 'low-confidence', at: new Date().toISOString() }), { mode: 0o600 });
    return { skipped: true, reason: 'low-confidence', candleTime, graded: gradedNow.length, preds };
  }

  const token = (process.env.TELEGRAM_BOT_TOKEN ?? '').trim();
  const chatId = (process.env.TELEGRAM_GROUP_ID ?? '').trim();
  if (!token || !chatId) throw new Error('TELEGRAM_BOT_TOKEN / TELEGRAM_GROUP_ID missing in .env');
  // Chart first: live candles + gold ghost candle in one image, short caption.
  const caption = formatGhostTelegram(preds, { graded: gradedNow, lessons, source }).slice(0, 1024);
  let body = null;
  try {
    const png = ghostChartPng(preds, candlesBySymbol, gradedNow);
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('caption', caption);
    form.append('photo', new Blob([png], { type: 'image/png' }), 'ghost-live-chart.png');
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: form });
    body = await res.json().catch(() => null);
    if (!body?.ok) throw new Error(body?.description ?? res.status);
  } catch (e) {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: caption, disable_web_page_preview: true }),
    });
    body = await res.json().catch(() => null);
    if (!body?.ok) throw new Error(`Telegram ghost post failed: ${body?.description ?? res.status} (photo: ${e.message})`);
  }
  for (const symbol of GHOST_SYMBOLS) {
    history.records.push({ symbol, tf: '1h', pred: preds[symbol], source, at: new Date().toISOString() });
  }
  saveHistory();
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile, JSON.stringify({ candleTime, messageId: body.result.message_id, at: new Date().toISOString() }), { mode: 0o600 });
  return { skipped: false, candleTime, messageId: body.result.message_id, graded: gradedNow.length, source, lessons };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  postGhostTelegram(loadConfig({}))
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
