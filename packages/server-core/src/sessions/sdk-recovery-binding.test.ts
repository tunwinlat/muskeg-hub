import { expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSdkRecoveryHeader } from '@craft-agent/shared/sessions';
import { bindRecoveryCandidate } from './sdk-recovery-binding';

test('trusted ownership fills omitted privacy only for an exact, unconflicted binding', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'recovery-binding-')));
  const dir = join(root, 'sessions', 'session-1');
  await mkdir(dir, { recursive: true });
  const id = '12345678-1234-1234-1234-123456789abc';
  const ownership = { sdkSessionId: id, sdkCwd: root, isPrivate: false };
  const header = (extra = {}) => JSON.stringify({ id: 'session-1', sdkSessionId: id, sdkCwd: root, ...extra });
  const discover = async () => {
    const candidate = await discoverSdkRecoveryHeader(root, 'session-1', () => 'claude');
    if (candidate.outcome !== 'candidate') throw new Error('Expected candidate');
    return candidate;
  };
  await writeFile(join(dir, 'session.jsonl.corrupt-1'), header());
  let candidate = await discover();
  expect(candidate.isPrivate).toBe(true);
  expect((await bindRecoveryCandidate(candidate, ownership))?.isPrivate).toBe(false);
  expect((await bindRecoveryCandidate(candidate, { ...ownership, isPrivate: true }))?.isPrivate).toBe(true);
  expect(await bindRecoveryCandidate(candidate, { ...ownership, sdkSessionId: 'different' })).toBeNull();
  expect(await bindRecoveryCandidate(candidate, { ...ownership, sdkCwd: dir })).toBeNull();
  await writeFile(join(dir, 'session.jsonl.tmp'), header({ isPrivate: true }));
  candidate = await discover();
  expect((await bindRecoveryCandidate(candidate, ownership))?.isPrivate).toBe(true);
  await writeFile(join(dir, 'session.jsonl.tmp'), header({ sdkSessionId: '87654321-1234-1234-1234-123456789abc' }));
  candidate = await discover();
  expect(candidate.privacyEvidence).toBe('private-or-conflicting');
  expect((await bindRecoveryCandidate(candidate, { ...ownership, sdkSessionId: candidate.sdkSessionId }))?.isPrivate).toBe(true);
});
