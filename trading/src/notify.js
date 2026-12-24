import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.js';
import { botTag } from './plain.js';

const logFile = path.join(STATE_DIR, 'bot.log');
const journalFile = path.join(STATE_DIR, 'journal.csv');
const ensureStateDir = () => fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
const TELEGRAM_TIMEOUT_MS = 8000;

async function telegramFetch(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TELEGRAM_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok) {
      throw new Error(`Telegram HTTP ${response.status}: ${result?.description ?? 'invalid response'}`);
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

export function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.join(' ')}`;
  console.log(line);
  ensureStateDir();
  fs.appendFileSync(logFile, line + '\n', { mode: 0o600 });
}

export async function telegram(cfg, text) {
  if (!cfg.telegramToken || !cfg.telegramChatId) return;
  try {
    await telegramFetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.telegramChatId, text: `${botTag(cfg)}\n\n${text}` }),
    });
  } catch (e) {
    log('telegram failed:', e.message);
  }
}

// Owner message with inline buttons (taps are handled by the Telegram agent, same bot token).
export async function alertButtons(cfg, text, keyboard) {
  log(text.split('\n')[0]);
  if (!cfg.telegramToken || !cfg.telegramChatId) return;
  try {
    await telegramFetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.telegramChatId, text: `${botTag(cfg)}\n\n${text}`, reply_markup: { inline_keyboard: keyboard } }),
    });
  } catch (e) {
    log('telegram failed:', e.message);
  }
}

// Community signal (no account size, no qty). Only OPEN and CLOSE, only when TELEGRAM_GROUP_ID is set.
export async function groupSignal(cfg, text) {
  if (!cfg.telegramToken || !cfg.telegramGroupId || !cfg.groupShare.includes('trades')) return;
  const tag = cfg.mode === 'live' ? '' : '🧪 စမ်းသပ် (Paper) Trade · ငွေအစစ် မဟုတ်\n';
  try {
    await telegramFetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: cfg.telegramGroupId, disable_web_page_preview: true,
        text: `${tag}${text}\n\n⚠️ ငွေရေးကြေးရေး အကြံပြုချက် မဟုတ်ပါ။ Bot လည်း မှားနိုင်ပါတယ်။ ဆုံးရှုံးခံနိုင်တဲ့ ငွေနဲ့ပဲ ကိုယ်တိုင် ဆုံးဖြတ်ပါ။` }),
    });
  } catch (e) {
    log('group telegram failed:', e.message);
  }
}

// Photo + caption to the community channel (caption max 1024 characters).
export async function groupPhoto(cfg, png, caption) {
  if (!cfg.telegramToken || !cfg.telegramGroupId || !cfg.groupShare.includes('trades')) return false;
  return photoTo(cfg, cfg.telegramGroupId, png, caption);
}

// Photo + caption to the owner (alerts like OPEN). Falls back to text when it fails.
export async function alertPhoto(cfg, png, text) {
  log(text);
  if (!cfg.telegramToken || !cfg.telegramChatId) return;
  const cap = `${botTag(cfg)}\n\n${text}`;
  if (!png || !(await photoTo(cfg, cfg.telegramChatId, png, cap))) await telegram(cfg, text);
}

async function photoTo(cfg, chatId, png, caption) {
  try {
    const form = new FormData();
    form.append('chat_id', chatId);
    form.append('caption', caption.slice(0, 1024));
    form.append('photo', new Blob([png], { type: 'image/png' }), 'signal.png');
    await telegramFetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendPhoto`, { method: 'POST', body: form });
    return true;
  } catch (e) {
    log('group photo failed:', e.message);
    return false;
  }
}

export async function alert(cfg, text) {
  log(text);
  await telegram(cfg, text);
}

const HEADER = 'opened,closed,mode,market,symbol,strategy,side,entry,exit,qty,sl,tp,pnl_usdt,R,exit_reason,entry_reason\n';
export function journal(cfg, t) {
  ensureStateDir();
  if (!fs.existsSync(journalFile)) fs.writeFileSync(journalFile, HEADER, { mode: 0o600 });
  // Close recording is idempotent: if the bot crashes after appending but before
  // deleting the saved position, recovery calls journal() again with this ID.
  if (t.closeId && fs.readFileSync(journalFile, 'utf8').includes(`[zbclose:${t.closeId}]`)) return false;
  const reason = `${t.reason ?? ''}${t.closeId ? ` [zbclose:${t.closeId}]` : ''}`;
  const exitReason = [
    t.why,
    t.exitEstimated ? 'Exit price estimated' : null,
    cfg.mode !== 'paper' ? 'P&L uses estimated fees' : null,
    cfg.mode !== 'paper' && cfg.market === 'futures' ? 'Funding not included' : null,
  ].filter(Boolean).join(' · ');
  const row = [
    new Date(t.entryT).toISOString(), new Date(t.closedT ?? Date.now()).toISOString(), cfg.mode, cfg.market, cfg.symbol, cfg.strategy,
    t.side, t.entry, t.exit ?? '', t.qty, t.sl, t.tp, t.pnl?.toFixed(4) ?? '', t.R?.toFixed(2) ?? '', exitReason,
    `"${reason.replace(/"/g, "'").replace(/[\r\n]+/g, ' ')}"`,
  ];
  fs.appendFileSync(journalFile, row.join(',') + '\n', { mode: 0o600 });
  return true;
}
