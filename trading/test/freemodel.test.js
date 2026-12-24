import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.ZBOT_STATE_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'zbot-freemodel-state-'));
process.env.ZBOT_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'zbot-freemodel-data-'));
process.env.ZBOT_ENV_FILE ??= path.join(process.env.ZBOT_STATE_DIR, '.env');

const {
  createFreemodelClient, freemodelModel, freemodelOn, researchNews,
  FREEMODEL_BASE_URL, FREEMODEL_DEFAULT_MODEL, FREEMODEL_TOOL_DEFS,
} = await import('../src/agent/freemodel.js');
const { KEY_FIELDS } = await import('../src/service.js');
const { loadConfig } = await import('../src/config.js');

test('FreeModel stays off without FREEMODEL_API_KEY and uses the documented defaults', () => {
  assert.equal(freemodelOn({}), false);
  assert.equal(createFreemodelClient({}), null);
  assert.equal(freemodelModel({}), FREEMODEL_DEFAULT_MODEL);
  assert.equal(freemodelModel({ FREEMODEL_MODEL: 'gpt-6.2-astra' }), 'gpt-6.2-astra');
  const client = createFreemodelClient({ FREEMODEL_API_KEY: 'fm_test_key_not_real' });
  assert.equal(client.baseURL, FREEMODEL_BASE_URL);
  assert.equal(FREEMODEL_TOOL_DEFS[0].name, 'freemodel_research');
});

test('researchNews calls FreeModel chat completions and does not change paper mode', async () => {
  const calls = [];
  const client = {
    chat: {
      completions: {
        create: async (req) => {
          calls.push(req);
          return { choices: [{ message: { content: 'BTC သတင်း အကျဉ်း\n\nသတင်းသက်သက်ပါ။ ငွေကြေးအကြံပေးချက် မဟုတ်ပါ။' } }], usage: { prompt_tokens: 12, completion_tokens: 8 } };
        },
      },
    },
  };
  const result = await researchNews({
    query: 'What moved BTC?',
    headlines: [{ title: 'Bitcoin ETF inflows rise', src: 'Decrypt', link: 'https://decrypt.co/example', desc: 'Funds bought BTC' }],
  }, { client, env: { FREEMODEL_API_KEY: 'fm_test_key_not_real' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'gpt-6.2-astra');
  assert.match(calls[0].messages[1].content, /Bitcoin ETF inflows rise/);
  assert.match(result.text, /BTC သတင်း/);
  const cfg = loadConfig({});
  assert.equal(cfg.mode, 'paper');
  assert.equal(String(process.env.LIVE_CONFIRM ?? ''), '');
});

test('dashboard accepts a FreeModel key and SKILL documents research-only use', () => {
  assert.ok(KEY_FIELDS.FREEMODEL_API_KEY.re.test('fm_' + 'a'.repeat(24)));
  const skill = fs.readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8');
  assert.ok(skill.includes('FREEMODEL_API_KEY'));
  assert.ok(skill.includes('gpt-6.2-astra'));
  const example = fs.readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(example, /^FREEMODEL_API_KEY=$/m);
  assert.doesNotMatch(example, /fm_[A-Za-z0-9]{8,}/);
});
