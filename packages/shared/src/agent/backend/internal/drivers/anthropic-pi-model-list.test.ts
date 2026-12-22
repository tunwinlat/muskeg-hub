import { afterEach, expect, it } from 'bun:test';
import { listAnthropicPiModels } from './anthropic-pi-model-list.ts';
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

it('accepts only complete active metadata and follows pagination', async () => {
  let page = 0;
  const valid = { type: 'model', id: 'claude-future', lifecycle: 'active', line: 'sonnet', display_name: 'Future',
    max_input_tokens: 200000, max_tokens: 8192, capabilities: { image_input: { supported: true }, thinking: { types: { disabled: { supported: true } } } } };
  globalThis.fetch = (async () => new Response(JSON.stringify(++page === 1
    ? { data: [{ ...valid, id: 'retired', lifecycle: 'retired' }, { ...valid, id: 'missing', capabilities: null }], has_more: true, last_id: 'cursor' }
    : { data: [valid], has_more: false }))) as unknown as typeof fetch;
  const models = await listAnthropicPiModels('fixture', 1000);
  expect(models.map(m => m.id)).toEqual(['pi/claude-future']);
  expect(models[0]?.piRuntime).toEqual({ api: 'anthropic-messages', maxTokens: 8192, supportsImages: true });
});
