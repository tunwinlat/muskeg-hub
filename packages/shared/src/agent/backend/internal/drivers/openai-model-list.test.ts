import { afterEach, describe, expect, it } from 'bun:test';
import { listOpenAiChatModels } from './openai-model-list.ts';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const catalog = [{ id: 'pi/known', name: 'Known' }] as any;

describe('OpenAI account model list', () => {
  it('follows pages and exposes only SDK-certified model IDs', async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url));
      expect(init?.redirect).toBe('error');
      return new Response(JSON.stringify(urls.length === 1
        ? { data: [{ object: 'model', id: 'unknown' }], has_more: true, last_id: 'cursor' }
        : { data: [{ object: 'model', id: 'known' }], has_more: false }));
    }) as typeof fetch;
    expect(await listOpenAiChatModels('test-key', catalog, 1000)).toEqual(catalog);
    expect(urls[1]).toContain('after=cursor');
  });

  it('fails on a repeated cursor rather than accepting a partial result', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: [], has_more: true, last_id: 'same' }))) as unknown as typeof fetch;
    await expect(listOpenAiChatModels('test-key', catalog, 1000)).rejects.toThrow('cursor');
  });

  it('does not disclose provider error bodies', async () => {
    globalThis.fetch = (async () => new Response('secret', { status: 401 })) as unknown as typeof fetch;
    await expect(listOpenAiChatModels('test-key', catalog, 1000)).rejects.toThrow('OpenAI model list failed (401)');
  });
});
