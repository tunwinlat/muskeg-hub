import { expect, it, mock } from 'bun:test';
mock.module('../../../../auth/github-copilot.ts', () => ({
  refreshGitHubCopilotToken: async () => ({ access: 'fixture' }),
  getBaseUrlFromToken: () => 'https://example.invalid',
}));
const { piDriver } = await import('./pi.ts');
const previous = globalThis.fetch;

it('reports a bundled source when the Copilot API returns no enabled models', async () => {
  globalThis.fetch = (async () => Response.json({ data: [] })) as unknown as typeof fetch;
  try {
    const result = await piDriver.fetchModels!({ connection: { slug: 'fixture', name: 'Fixture', providerType: 'pi', authType: 'oauth', piAuthProvider: 'github-copilot', createdAt: 1 },
      credentials: { oauthAccessToken: 'fixture' }, timeoutMs: 1000, hostRuntime: {} as any, resolvedPaths: {} as any });
    expect(result.source).toBe('bundled');
    expect(result.models.length).toBeGreaterThan(0);
  } finally { globalThis.fetch = previous; }
});

it('keeps the live Copilot path for enabled account models', async () => {
  globalThis.fetch = (async () => Response.json({ data: [{ id: 'fixture-model', name: 'Fixture', policy: { state: 'enabled' } }] })) as unknown as typeof fetch;
  try {
    const result = await piDriver.fetchModels!({ connection: { slug: 'fixture', name: 'Fixture', providerType: 'pi', authType: 'oauth', piAuthProvider: 'github-copilot', createdAt: 1 },
      credentials: { oauthAccessToken: 'fixture' }, timeoutMs: 1000, hostRuntime: {} as any, resolvedPaths: {} as any });
    expect(result.source).toBe('live');
    expect(result.models.map(model => model.id)).toContain('fixture-model');
  } finally { globalThis.fetch = previous; }
});
