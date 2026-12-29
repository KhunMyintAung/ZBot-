// Ghost Candle AI prediction: owner's prompt template -> OpenRouter LLM ->
// strict JSON validated by validateGhostPrediction(). Falls back to the
// deterministic quant scorer when no key / any failure, labelled honestly.
import { buildGhostPrompt, validateGhostPrediction, predictGhostCandle } from './ghost-candle.js';

export async function predictGhostAI(symbol, candles, lesson = {}, fetchImpl = fetch, intervalMs) {
  const key = (process.env.OPENROUTER_API_KEY ?? '').trim();
  const model = (process.env.GHOST_AI_MODEL ?? process.env.OPENROUTER_MODEL ?? '').trim() || 'openai/gpt-5.6-sol';
  if (!key.startsWith('sk-or-')) return { ...predictGhostCandle(candles, lesson, intervalMs), engine: 'quant' };
  try {
    const res = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 400,
        messages: [{ role: 'user', content: buildGhostPrompt(symbol, candles, lesson, intervalMs) }],
      }),
      signal: AbortSignal.timeout(45000),
    });
    const body = await res.json().catch(() => null);
    const text = body?.choices?.[0]?.message?.content ?? '';
    const json = JSON.parse(text.replace(/```json|```/g, '').trim());
    const pred = validateGhostPrediction(json, candles);
    pred.confidence = Math.max(0, Math.min(100, pred.confidence + (lesson.confidenceAdj ?? 0)));
    return { ...pred, engine: `ai:${model}` };
  } catch (e) {
    return { ...predictGhostCandle(candles, lesson, intervalMs), engine: 'quant', aiError: e.message };
  }
}
