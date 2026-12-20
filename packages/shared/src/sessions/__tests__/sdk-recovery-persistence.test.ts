import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { persistSdkRecovery, previewSdkRecovery } from '../sdk-recovery-persistence.ts';
import { serializeSession } from '../bundle.ts';
import { loadSession } from '../storage.ts';

describe('SDK recovery persistence', () => {
  test('derives missing name and creation time from recovered messages', async () => {
    const root = mkdtempSync(join(tmpdir(), 'recovery-'));
    const result = await persistSdkRecovery(root, { outcome: 'candidate', sessionId: 'old', sdkSessionId: 'sdk', sdkCwd: '/old', isPrivate: false }, [
      { id: 'a', type: 'assistant', content: 'reply', timestamp: 200 },
      { id: 'b', type: 'user', content: '  hello\nworld  ', timestamp: 100 },
    ], { generateId: () => 'recovered' });
    expect(result).toMatchObject({ name: 'hello world', createdAt: 100, lastUsedAt: 200 });
    expect(loadSession(root, result.id)).toMatchObject({ name: 'hello world', createdAt: 100 });
  });
  test('retries collisions and preserves source bytes, privacy and provenance', async () => {
    const root = mkdtempSync(join(tmpdir(), 'recovery-'));
    mkdirSync(join(root, 'sessions', 'existing'), { recursive: true });
    const original = join(root, 'sessions', 'existing', 'session.jsonl');
    writeFileSync(original, 'original bytes');
    const candidate = { outcome: 'candidate' as const, sessionId: 'existing', sdkSessionId: 'sdk-id', sdkCwd: '/old/cwd', isPrivate: true, name: 'secret', createdAt: 100, lastUsedAt: 200 };
    const messages = [{ id: 'm', type: 'user' as const, content: 'secret', timestamp: 123 }];
    const ids = ['existing', 'recovered'];
    const result = await persistSdkRecovery(root, candidate, messages, { generateId: () => ids.shift()! });
    expect(readFileSync(original, 'utf8')).toBe('original bytes');
    expect(result.id).toBe('recovered');
    expect(result.sdkSessionId).toBeUndefined();
    expect(result.sdkCwd).toBe(join(root, 'sessions', 'recovered'));
    expect(result.isPrivate).toBe(true);
    expect([result.name, result.createdAt, result.lastUsedAt]).toEqual(['secret', 100, 200]);
    const loaded = loadSession(root, result.id)!;
    expect(serializeSession(root, result.id)?.session.header.recoveredFrom).toBeUndefined();
    expect(loaded.recoveredFrom).toEqual({ sessionId: 'existing', sdkSessionId: 'sdk-id', sdkCwd: '/old/cwd', recoveryNonce: expect.any(String) });
    expect(loaded.messages[0]?.content).toBe('secret');
    expect(previewSdkRecovery(messages, true)).toEqual({ messageCount: 1, lastActivity: 123, incompleteTail: true });
  });
  test('rejects empty conversion before creating any directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'recovery-'));
    await expect(persistSdkRecovery(root, { outcome: 'candidate', sessionId: 'old', sdkSessionId: 'sdk', sdkCwd: '/old', isPrivate: false }, [])).rejects.toThrow();
    expect(existsSync(join(root, 'sessions'))).toBe(false);
  });
  test('preserves an explicitly non-private source', async () => {
    const root = mkdtempSync(join(tmpdir(), 'recovery-'));
    const result = await persistSdkRecovery(root, { outcome: 'candidate', sessionId: 'old', sdkSessionId: 'sdk', sdkCwd: '/old', isPrivate: false }, [{ id: 'm', type: 'assistant', content: 'reply' }], { generateId: () => 'recovered' });
    expect(loadSession(root, result.id)?.isPrivate).toBe(false);
  });
});

test('refuses publication when private access is revoked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sdk-relock-'));
  const candidate = { outcome: 'candidate' as const, sessionId: 'old', sdkSessionId: 'sdk', sdkCwd: '/old', isPrivate: true };
  await expect(persistSdkRecovery(root, candidate, [{ id: 'm', type: 'assistant', content: 'reply' }], { generateId: () => 'new', beforePublish: () => { throw new Error('locked') } })).rejects.toThrow('locked');
  expect(existsSync(join(root, 'sessions', 'new'))).toBe(false);
});
