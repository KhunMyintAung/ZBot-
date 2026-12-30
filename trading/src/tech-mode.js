// AI Brain tech-switch (owner directive 2026-12-30: "Tech ချက်ချင်းပြောင်းနိုင်ရမယ်
// AI Brain ပါနေတာကို"). When a sudden market spike/drop is detected, the AI
// brain immediately decides the Paper tech mode:
//   VOLATILE_PAUSE - pause new Paper entries (default 60m), existing managed
//   NORMAL         - keep breakout1h as-is
// Decision is written to state/tech-mode.json; bot.js checks it before every
// new entry, so the switch takes effect on the next tick, no restart needed.
// Paper only. AI failure falls back to the rule: spike => VOLATILE_PAUSE 60m.
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './config.js';

export const TECH_MODE_FILE = path.join(STATE_DIR, 'tech-mode.json');

export function readTechMode(now = Date.now()) {
  try {
    const d = JSON.parse(fs.readFileSync(TECH_MODE_FILE, 'utf8'));
    if (d.mode === 'VOLATILE_PAUSE' && d.until > now) return d;
  } catch { /* none */ }
  return { mode: 'NORMAL' };
}
export function writeTechMode(d) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(TECH_MODE_FILE, JSON.stringify(d));
  return d;
}

export async function aiBrainTechDecision({ symbol, chPct, window, price }) {
  const fallback = { mode: 'VOLATILE_PAUSE', pauseMinutes: 60, engine: 'rule',
    reasonMm: `${symbol} ${window} အတွင်း ${chPct.toFixed(2)}% ရုတ်တရပ် လှုပ်လို့ Paper entry အသစ် ၁ နာရီ ခဏရပ်ထားပါတယ်` };
  const key = (process.env.OPENROUTER_API_KEY ?? '').trim();
  if (!key) return fallback;
  try {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: (process.env.OPENROUTER_MODEL ?? '').trim() || 'openai/gpt-4.1-mini',
        temperature: 0.2, max_tokens: 200,
        messages: [
          { role: 'system', content: 'You are ZBot AI Brain. A sudden crypto price move was detected. Decide Paper trading tech mode. Reply ONLY JSON: {"mode":"VOLATILE_PAUSE"|"NORMAL","pauseMinutes":30|60|120,"reasonMm":"short Burmese reason"}. VOLATILE_PAUSE pauses new entries while volatility is extreme; NORMAL keeps breakout strategy. Prefer pause on moves >=3% in 5m or liquidation-cascade signs.' },
          { role: 'user', content: `${symbol} moved ${chPct.toFixed(2)}% in ${window}, price now ${price}. Fear&Greed extreme fear recently. Decide.` },
        ],
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!r.ok) return fallback;
    const d = await r.json();
    const txt = d.choices?.[0]?.message?.content ?? '';
    const j = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    if (!['VOLATILE_PAUSE', 'NORMAL'].includes(j.mode)) return fallback;
    return { mode: j.mode, pauseMinutes: [30, 60, 120].includes(j.pauseMinutes) ? j.pauseMinutes : 60,
      engine: 'ai', reasonMm: String(j.reasonMm || fallback.reasonMm).slice(0, 300) };
  } catch { return fallback; }
}
