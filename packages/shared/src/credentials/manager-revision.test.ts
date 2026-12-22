import { expect, it } from 'bun:test';
import { CredentialManager, getLlmCredentialRevision } from './manager.ts';

it('invalidates derived choices during and after overlapping credential writes', async () => {
  const manager = new CredentialManager() as any;
  const pending: Array<() => void> = [];
  const backend = { name: 'fixture', set: () => new Promise<void>(resolve => pending.push(resolve)) };
  manager.initialized = true;
  manager.writeBackend = backend;
  const id = { type: 'llm_api_key', connectionSlug: 'revision-fixture' } as const;
  const before = getLlmCredentialRevision(id.connectionSlug);
  const first = manager.set(id, { value: 'fixture' });
  const second = manager.set(id, { value: 'fixture' });
  await Promise.resolve(); await Promise.resolve();
  expect(getLlmCredentialRevision(id.connectionSlug)).toBe(-1);
  pending[0]!(); await first;
  expect(getLlmCredentialRevision(id.connectionSlug)).toBe(-1);
  pending[1]!(); await second;
  expect(getLlmCredentialRevision(id.connectionSlug)).toBeGreaterThan(before);
});
