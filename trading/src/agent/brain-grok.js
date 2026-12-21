import OpenAI from 'openai';
import { OpenAIBrain, openaiKeyProblem } from './brain-openai.js';

// Grok (xAI) speaks the OpenAI Chat Completions API, so it reuses OpenAIBrain
// with xAI's base URL. Grok reads news / proposes signals; Muse + ZBot risk
// gates still verify before any paper entry (see trading/SKILL.md).
export const GROK_BASE_URL = 'https://api.x.ai/v1';
export const GROK_DEFAULT_MODEL = 'grok-4.3';

export const grokApiKey = (env = process.env) => (env.XAI_API_KEY ?? '').trim();
export const grokModel = (env = process.env) => (env.GROK_MODEL ?? '').trim() || GROK_DEFAULT_MODEL;
export const grokOn = (env = process.env) => !!grokApiKey(env);

export function createGrokBrain({ dailyUsd = 0, priceIn = 0, priceOut = 0 } = {}, env = process.env) {
  const apiKey = grokApiKey(env);
  if (!apiKey) return null;
  return new OpenAIBrain({
    apiKey,
    baseURL: GROK_BASE_URL,
    model: grokModel(env),
    provider: 'grok',
    dailyUsd,
    priceIn: Number(env.GROK_PRICE_IN ?? priceIn) || 0,
    priceOut: Number(env.GROK_PRICE_OUT ?? priceOut) || 0,
  });
}

export const grokKeyProblem = openaiKeyProblem;

export function grokError(e) {
  if (e instanceof OpenAI.AuthenticationError) return 'Grok API key မှားနေပါတယ် (XAI_API_KEY ကို စစ်ပါ)။';
  if (e instanceof OpenAI.PermissionDeniedError) return 'Grok က ခွင့်မပြုပါ (xAI account / key / model ကို စစ်ပါ)။';
  if (e instanceof OpenAI.RateLimitError) return 'Grok limit/credit ပြည့်နေပါတယ်။ console.x.ai မှာ စစ်ပြီး ခဏနေမှ ပြန်မေးပါ။';
  if (e instanceof OpenAI.APIConnectionError) return 'Grok ကို ချိတ်မရပါ (internet)။ ခဏနေ ပြန်ကြိုးစားပါ။';
  if (e instanceof OpenAI.NotFoundError) return 'Grok model နာမည် မှားနေပါတယ် (GROK_MODEL ကို စစ်ပါ)။';
  if (e instanceof OpenAI.APIError) return `Grok error ${e.status ?? ''}: ${String(e.message).slice(0, 300)}`;
  return null;
}
