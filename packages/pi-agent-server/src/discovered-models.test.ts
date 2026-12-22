import { describe, expect, it } from 'bun:test';
import { createTestPiRuntime } from './test-fixtures/pi-runtime.ts';
import { registerDiscoveredAnthropicModels } from './discovered-models.ts';
import { resolvePiModel } from './model-resolution.ts';
import { streamSimple } from '@earendil-works/pi-ai/compat';
import { piDriver } from '../../shared/src/agent/backend/internal/drivers/pi.ts';
import { registerPiDiscoveredModelResolver } from '../../shared/src/config/pi-discovered-resolver.ts';

describe('discovered Anthropic runtime models', () => {
  it('resolves a validated new ID through the real connection registry without losing bundled models', async () => {
    const { modelRegistry } = await createTestPiRuntime();
    const prior = modelRegistry.getAll().filter(m => m.provider === 'anthropic');
    const ids = registerDiscoveredAnthropicModels(modelRegistry, [{ id: 'pi/claude-synthetic-future', contextWindow: 200_000,
      piRuntime: { api: 'anthropic-messages', maxTokens: 8192, supportsImages: true } }]);
    const model = resolvePiModel(modelRegistry, 'pi/claude-synthetic-future', 'anthropic');
    expect(ids.has('claude-synthetic-future')).toBe(true);
    expect(model?.api).toBe('anthropic-messages');
    expect(model?.provider).toBe('anthropic');
    expect(model?.contextWindow).toBe(200_000);
    expect(model?.input).toEqual(['text', 'image']);
    expect(resolvePiModel(modelRegistry, 'pi/claude-synthetic-future', 'openai')).toBeUndefined();
    expect(resolvePiModel(modelRegistry, 'pi/claude-synthetic-future', 'anthropic', true)).toBeUndefined();
    expect(prior.every(m => !!modelRegistry.find('anthropic', m.id))).toBe(true);
  });

  it('dispatches the new ID through the Anthropic API adapter using a synthetic response', async () => {
    const { modelRegistry } = await createTestPiRuntime();
    registerDiscoveredAnthropicModels(modelRegistry, [{ id: 'pi/claude-synthetic-future', contextWindow: 200_000,
      piRuntime: { api: 'anthropic-messages', maxTokens: 8192, supportsImages: false } }]);
    const model = resolvePiModel(modelRegistry, 'pi/claude-synthetic-future', 'anthropic')!;
    const previous = globalThis.fetch;
    let sent = '';
    globalThis.fetch = (async (request: Request | string | URL, init?: RequestInit) => {
      sent = typeof init?.body === 'string' ? init.body : request instanceof Request ? await request.text() : '';
      return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture' } }),
        { status: 400, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const stream = streamSimple(model, { messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] }, { apiKey: 'fixture' });
      await stream.result();
      expect(JSON.parse(sent).model).toBe('claude-synthetic-future');
    } finally { globalThis.fetch = previous; }
  });

  it('carries a newly discovered picker ID through the driver into SDK dispatch', async () => {
    const previous = globalThis.fetch;
    let sent = '';
    const info = { type: 'model', id: 'claude-synthetic-future', lifecycle: 'active', line: 'sonnet', display_name: 'Synthetic',
      max_input_tokens: 200000, max_tokens: 8192, capabilities: { image_input: { supported: false }, thinking: { types: { disabled: { supported: true } } } } };
    globalThis.fetch = (async (request: Request | string | URL, init?: RequestInit) => {
      if (String(request).includes('/v1/models')) return Response.json({ data: [info], has_more: false });
      sent = typeof init?.body === 'string' ? init.body : request instanceof Request ? await request.text() : '';
      return new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fixture' } }),
        { status: 400, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    try {
      const connection: any = { slug: 'synthetic', name: 'Synthetic', providerType: 'pi', piAuthProvider: 'anthropic', authType: 'api_key', createdAt: 1 };
      const discovered = await piDriver.fetchModels!({ connection, credentials: { apiKey: 'fixture' }, timeoutMs: 1000, hostRuntime: {} as any, resolvedPaths: {} as any });
      connection.models = ['pi/claude-synthetic-future'];
      registerPiDiscoveredModelResolver(() => discovered.models);
      const runtime = piDriver.buildRuntime({ context: { connection, provider: 'pi', resolvedModel: 'pi/claude-synthetic-future', capabilities: { needsHttpPoolServer: false } }, coreConfig: {} as any, hostRuntime: {} as any, resolvedPaths: {} as any });
      const { modelRegistry } = await createTestPiRuntime();
      registerDiscoveredAnthropicModels(modelRegistry, runtime.customModels ?? []);
      const model = resolvePiModel(modelRegistry, 'pi/claude-synthetic-future', 'anthropic')!;
      await streamSimple(model, { messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] }, { apiKey: 'fixture' }).result();
      expect(JSON.parse(sent).model).toBe('claude-synthetic-future');
    } finally { globalThis.fetch = previous; registerPiDiscoveredModelResolver(undefined); }
  });
});
