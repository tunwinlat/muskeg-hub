/**
 * The chat's media picker: a picked model is always used for its role. Isolated (mock.module):
 * the connections and credentials are fakes.
 */
import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LlmConnection } from '../../config/llm-connections.ts';

const CONNECTIONS = [
  {
    slug: 'venice', name: 'Venice', baseUrl: 'https://venice.example.test/api/v1', mediaApi: { style: 'venice' },
    mediaModels: [
      { id: 'z-image-turbo', role: 'image' },
      { id: 'flux-2-pro', role: 'image', name: 'Flux 2 Pro' },
      { id: 'qwen-edit', role: 'image-edit' },
    ],
  },
  {
    slug: 'openai', name: 'OpenAI', baseUrl: 'https://openai.example.test/v1', mediaApi: { style: 'openai' },
    mediaModels: [{ id: 'gpt-image-2', role: 'image' }],
  },
] as unknown as LlmConnection[];

let configReads = 0;
mock.module('../../config/storage.ts', () => ({
  loadStoredConfig: () => {
    configReads++;
    return { llmConnections: CONNECTIONS, defaultLlmConnection: 'venice', defaultMediaConnection: 'venice' };
  },
}));
mock.module('../../credentials/manager.ts', () => ({
  // Connections named in KEYLESS have no stored key.
  getCredentialManager: () => ({ getLlmApiKey: async (slug: string) => (slug === 'local' || slug === 'nokey' ? undefined : 'test-key') }),
}));

const {
  mediaChoices, resolveMediaConnection, runGenerateImage, sanitizeMediaSelection, describeMediaModels, pruneStaleMediaSelection, defaultMediaBaseUrl,
} = await import('../service.ts');

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

// The "openai" connection is a loopback provider: keyed calls go over the pinned node transport (#31), not fetch.
const calls: Array<{ url: string; body: any; authorization?: string }> = [];
const provider = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c: Buffer) => { body += c; });
  req.on('end', () => {
    calls.push({ url: req.url ?? '', body: JSON.parse(body), authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }));
  });
});
await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
const providerBase = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
(CONNECTIONS[1] as { baseUrl: string }).baseUrl = providerBase;
afterAll(() => { provider.closeAllConnections(); provider.close(); });

let dir: string | undefined;
afterEach(() => {
  calls.length = 0;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

test('without a pick: the session connection\'s first model, or the one the agent asks for', () => {
  expect(resolveMediaConnection('image', 'venice').model.id).toBe('z-image-turbo');
  expect(resolveMediaConnection('image', 'venice', 'gpt-image-2')).toMatchObject({ connection: { slug: 'openai' }, model: { id: 'gpt-image-2' } });
  expect(resolveMediaConnection('image', 'venice').chosenInChat).toBeUndefined();
});

test('a pick wins over the agent\'s requested model, across connections, and says so', () => {
  const selection = { image: { connection: 'openai', model: 'gpt-image-2' } };
  expect(resolveMediaConnection('image', 'venice', undefined, selection)).toMatchObject({ connection: { slug: 'openai' }, model: { id: 'gpt-image-2' }, chosenInChat: true });
  const overridden = resolveMediaConnection('image', 'venice', 'flux-2-pro', selection);
  expect(overridden.model.id).toBe('gpt-image-2');
  expect(overridden.note).toContain('instead of flux-2-pro');
  // Roles without a pick still resolve automatically
  expect(resolveMediaConnection('image-edit', 'venice', undefined, selection).model.id).toBe('qwen-edit');
});

test('a pick whose model was removed falls back to Automatic with a note, like the picker shows (#42 M5)', () => {
  const stale = { image: { connection: 'venice', model: 'gone' } };
  const auto = resolveMediaConnection('image', 'venice', undefined, stale);
  expect(auto).toMatchObject({ connection: { slug: 'venice' }, model: { id: 'z-image-turbo' } });
  expect(auto.chosenInChat).toBeUndefined();
  expect(auto.note).toContain('no longer set up');
  expect(auto.note).toContain('Automatic');
  // A removed connection too, and the agent's requested model still applies on the way
  expect(resolveMediaConnection('image', 'venice', 'gpt-image-2', { image: { connection: 'removed', model: 'x' } }))
    .toMatchObject({ connection: { slug: 'openai' }, model: { id: 'gpt-image-2' }, note: expect.stringContaining('no longer set up') });
  // The picker agrees: that role shows Automatic, not the stale pick
  const roles = mediaChoices('venice', stale);
  expect(roles[0]!.selected).toBeUndefined();
  expect(roles[0]!.automatic).toEqual({ connection: 'venice', model: 'z-image-turbo' });
  // Nothing set up for the role at all still fails clearly
  expect(() => resolveMediaConnection('text-to-video', 'venice', undefined, { 'text-to-video': { connection: 'venice', model: 'gone' } })).toThrow('No Text → video model is set up');
});

test('pruneStaleMediaSelection keeps live choices and reports the stale ones', () => {
  const live = { connection: 'venice', model: 'flux-2-pro' };
  const gone = { connection: 'venice', model: 'gone' };
  expect(pruneStaleMediaSelection({ image: live, 'image-edit': gone })).toEqual({ selection: { image: live }, stale: [{ role: 'image-edit', choice: gone }] });
  expect(pruneStaleMediaSelection({ image: gone })).toEqual({ selection: undefined, stale: [{ role: 'image', choice: gone }] });
  const same = { image: live };
  expect(pruneStaleMediaSelection(same).selection).toBe(same);
  expect(pruneStaleMediaSelection(undefined)).toEqual({ selection: undefined, stale: [] });
});

test('opening the picker reads the config once (#42 O2)', () => {
  configReads = 0;
  mediaChoices('venice', { image: { connection: 'venice', model: 'flux-2-pro' }, 'image-edit': { connection: 'venice', model: 'gone' } });
  expect(configReads).toBe(1);
  configReads = 0;
  resolveMediaConnection('image', 'venice', 'gpt-image-2', { image: { connection: 'venice', model: 'gone' } });
  expect(configReads).toBe(1);
});

test('picker choices: options per role, the pick, and what automatic resolves to', () => {
  const roles = mediaChoices('venice', { image: { connection: 'venice', model: 'flux-2-pro' }, 'image-edit': { connection: 'venice', model: 'gone' } });
  expect(roles.map(r => r.role)).toEqual(['image', 'image-edit']);
  expect(roles[0]!.options.map(o => `${o.connection}/${o.model}`)).toEqual(['venice/z-image-turbo', 'venice/flux-2-pro', 'openai/gpt-image-2']);
  expect(roles[0]!.options[1]).toMatchObject({ name: 'Flux 2 Pro', connectionName: 'Venice' });
  expect(roles[0]!.selected).toEqual({ connection: 'venice', model: 'flux-2-pro' });
  expect(roles[0]!.automatic).toEqual({ connection: 'venice', model: 'z-image-turbo' });
  // A stale pick is not shown as selected
  expect(roles[1]!.selected).toBeUndefined();
  expect(sanitizeMediaSelection({ image: { connection: 'a', model: 'b' }, bogus: { connection: 'x', model: 'y' }, video: 'nope' }))
    .toEqual({ image: { connection: 'a', model: 'b' } });
  expect(sanitizeMediaSelection({})).toBeUndefined();
  expect(describeMediaModels('venice', undefined, { image: { connection: 'openai', model: 'gpt-image-2' } }))
    .toContain('Image generation: gpt-image-2 on OpenAI');
});

test('generation calls the picked provider and model', async () => {
  dir = mkdtempSync(join(tmpdir(), 'craft-media-pick-'));
  const result = await runGenerateImage(
    { sessionConnection: 'venice', dataFolderPath: dir, selection: { image: { connection: 'openai', model: 'gpt-image-2' } } },
    { prompt: 'a fox', model: 'z-image-turbo' },
  );
  expect(calls[0]!.url).toBe('/v1/images/generations'); // the picked "openai" connection's provider
  expect(calls[0]!.body.model).toBe('gpt-image-2');
  expect(result).toMatchObject({ model: { id: 'gpt-image-2' }, connection: { slug: 'openai' }, chosenInChat: true });
  expect(result.note).toContain('instead of z-image-turbo');
});

test('a connection without authentication (authType none) generates without a key; others still need one (#42 L4)', async () => {
  dir = mkdtempSync(join(tmpdir(), 'craft-media-keyless-'));
  CONNECTIONS.push(...([
    { slug: 'local', name: 'Local', authType: 'none', baseUrl: providerBase, mediaApi: { style: 'openai' }, mediaModels: [{ id: 'local-img', role: 'image' }] },
    { slug: 'nokey', name: 'No key', authType: 'api_key', baseUrl: providerBase, mediaApi: { style: 'openai' }, mediaModels: [{ id: 'keyed-img', role: 'image' }] },
  ] as unknown as LlmConnection[]));
  try {
    const sel = (connection: string, model: string) => ({ image: { connection, model } });
    await runGenerateImage({ dataFolderPath: dir, selection: sel('local', 'local-img') }, { prompt: 'a fox' });
    expect(calls[0]!.body.model).toBe('local-img');
    expect(calls[0]!.authorization).toBeUndefined(); // no Authorization header at all
    await expect(runGenerateImage({ dataFolderPath: dir, selection: sel('nokey', 'keyed-img') }, { prompt: 'a fox' })).rejects.toThrow('has no API key');
    expect(calls).toHaveLength(1);
  } finally {
    CONNECTIONS.splice(2);
  }
});

test('a connection without a base URL uses its provider\'s known default, else a clear error (#42 L4)', async () => {
  expect(defaultMediaBaseUrl({ piAuthProvider: 'openai' } as unknown as LlmConnection)).toBe('https://api.openai.com/v1');
  expect(defaultMediaBaseUrl({ piAuthProvider: 'venice' } as unknown as LlmConnection)).toBe('https://api.venice.ai/api/v1');
  expect(defaultMediaBaseUrl({ piAuthProvider: 'openai-eu' } as unknown as LlmConnection)).toBe('https://eu.api.openai.com/v1');
  expect(defaultMediaBaseUrl({ piAuthProvider: 'something-else' } as unknown as LlmConnection)).toBeUndefined();
  expect(defaultMediaBaseUrl({} as unknown as LlmConnection)).toBeUndefined();
  dir = mkdtempSync(join(tmpdir(), 'craft-media-nobase-'));
  CONNECTIONS.push({ slug: 'nobase', name: 'No base', authType: 'api_key', mediaModels: [{ id: 'm', role: 'image' }] } as unknown as LlmConnection);
  try {
    await expect(runGenerateImage({ dataFolderPath: dir, selection: { image: { connection: 'nobase', model: 'm' } } }, { prompt: 'p' }))
      .rejects.toThrow('has no base URL for media requests');
  } finally {
    CONNECTIONS.splice(2);
  }
});
