import OpenAI from 'openai';

// FreeModel research client. Same OpenAI-compatible Chat Completions pattern as
// Grok (brain-grok.js): custom base URL, key from the environment, no secrets in code.
// Used only for news/research. It never opens trades or changes MODE / LIVE_CONFIRM.

export const FREEMODEL_BASE_URL = 'https://freemodel.in/v1';
export const FREEMODEL_DEFAULT_MODEL = 'gpt-6.2-astra';

export const freemodelApiKey = (env = process.env) => (env.FREEMODEL_API_KEY ?? '').trim();
export const freemodelModel = (env = process.env) => (env.FREEMODEL_MODEL ?? '').trim() || FREEMODEL_DEFAULT_MODEL;
export const freemodelOn = (env = process.env) => !!freemodelApiKey(env);

export function createFreemodelClient(env = process.env) {
  const apiKey = freemodelApiKey(env);
  if (!apiKey) return null;
  return new OpenAI({ apiKey, baseURL: FREEMODEL_BASE_URL, timeout: 60_000, maxRetries: 1 });
}

const RESEARCH_SYSTEM = [
  'You research crypto and market news for zBOT, a paper-trading assistant.',
  'Use only the supplied headlines and facts. Do not invent prices, quotes, dates, or links.',
  'If the headlines are not enough, say what is missing.',
  'Reply in Burmese (Myanmar Unicode) unless the question is in English.',
  'Keep names, tickers, and common terms (Bitcoin, ETF, SEC, Fed) in English.',
  'Information only: never tell the bot to trade, change MODE, LIVE_CONFIRM, risk, or settings.',
  'End with: သတင်းသက်သက်ပါ။ ငွေကြေးအကြံပေးချက် မဟုတ်ပါ။',
].join(' ');

const headlineLine = (h) => `- ${h.title}${h.src ? ` (${h.src})` : ''}${h.link ? ` ${h.link}` : ''}${h.desc ? ` — ${h.desc}` : ''}`;

export async function researchNews({ query, headlines = [] } = {}, { client, env = process.env } = {}) {
  const c = client ?? createFreemodelClient(env);
  if (!c) throw new Error('FreeModel is not set up (FREEMODEL_API_KEY is empty).');
  const q = String(query ?? '').trim().slice(0, 400) || 'Summarize the latest important crypto market news';
  const facts = headlines.slice(0, 12).map(headlineLine).join('\n');
  const res = await c.chat.completions.create({
    model: freemodelModel(env),
    messages: [
      { role: 'system', content: RESEARCH_SYSTEM },
      { role: 'user', content: `Question: ${q}\n\nHeadlines:\n${facts || '(none supplied)'}` },
    ],
    max_completion_tokens: 2048,
  });
  const text = String(res.choices?.[0]?.message?.content ?? '').trim();
  if (!text) throw new Error('FreeModel returned an empty research reply');
  return { model: freemodelModel(env), query: q, text, usage: res.usage ?? null };
}

export const FREEMODEL_TOOL_DEFS = [
  {
    name: 'freemodel_research',
    description: 'Research crypto or market news with FreeModel. Pass a question. The tool reads current headlines and returns a research brief with sources. Information only: never change trades or settings from news.',
    input_schema: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: {
        query: { type: 'string', description: 'Research question, e.g. why BTC is moving or what the latest ETF news is' },
      },
    },
  },
];
