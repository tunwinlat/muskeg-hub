import { describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSdkRecoveryHeader as discover } from './sdk-recovery-discovery.ts';

const sdkSessionId = '12345678-1234-1234-1234-123456789abc';
const claude = () => 'claude' as const;
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'sdk-discovery-'));
  const dir = join(root, 'sessions', 'session-1');
  await mkdir(dir, { recursive: true });
  return { root, dir };
}
const header = (extra: object = {}) => JSON.stringify({ id: 'session-1', sdkSessionId, ...extra });

describe('SDK recovery header discovery', () => {
  test('finds quarantine with safe privacy and legacy cwd', async () => {
    const { root, dir } = await fixture();
    await writeFile(join(dir, 'session.jsonl.corrupt-1'), header({ workingDirectory: '/legacy', name: 'test' }));
    expect(await discover(root, 'session-1', claude)).toEqual({ outcome: 'candidate', sessionId: 'session-1', sdkSessionId, sdkCwd: '/legacy', isPrivate: true, privacyEvidence: 'no-private-evidence', name: 'test' });
  });
  test('valid main requires quarantine and has priority', async () => {
    const { root, dir } = await fixture();
    await writeFile(join(dir, 'session.jsonl'), header({ isPrivate: false }));
    expect((await discover(root, 'session-1', claude)).outcome).toBe('unavailable');
    await writeFile(join(dir, 'session.jsonl.corrupt-1-write'), header({ isPrivate: false }));
    expect((await discover(root, 'session-1', claude)).outcome).toBe('unavailable');
    await writeFile(join(dir, 'session.jsonl.corrupt-1'), 'bad');
    expect(await discover(root, 'session-1', claude)).toMatchObject({ outcome: 'candidate', isPrivate: false, sdkCwd: dir });
  });
  test('malformed, empty and wrong id fall through to temp', async () => {
    const { root, dir } = await fixture();
    await writeFile(join(dir, 'session.jsonl'), '');
    await writeFile(join(dir, 'session.jsonl.tmp'), header({ id: 'other' }));
    await writeFile(join(dir, 'session.jsonl.corrupt-1'), header());
    expect((await discover(root, 'session-1', claude)).outcome).toBe('candidate');
  });
  test('refuses unknown and other backends and invalid ids', async () => {
    const { root, dir } = await fixture();
    await writeFile(join(dir, 'session.jsonl.tmp'), header());
    expect((await discover(root, 'session-1', () => 'other')).outcome).toBe('unsupported-backend');
    expect(await discover(root, 'session-1', () => 'other')).toEqual({ outcome: 'unsupported-backend', isPrivate: true });
    await writeFile(join(dir, 'session.jsonl.tmp'), header({ isPrivate: false }));
    expect(await discover(root, 'session-1', () => 'other')).toEqual({ outcome: 'unsupported-backend', isPrivate: false });
    expect((await discover(root, 'session-1', () => 'unknown')).outcome).toBe('unavailable');
    expect((await discover(root, '../session-1', claude)).outcome).toBe('unavailable');
    await writeFile(join(dir, 'session.jsonl.tmp'), header({ sdkSessionId: '../bad' }));
    expect((await discover(root, 'session-1', claude)).outcome).toBe('unavailable');
    expect((await discover(root, 'session-1', () => 'other')).outcome).toBe('unsupported-backend');
  });
  test('aggregates privacy across all surviving headers', async () => {
    const { root, dir } = await fixture();
    await writeFile(join(dir, 'session.jsonl'), header({ isPrivate: false }));
    await writeFile(join(dir, 'session.jsonl.corrupt-1'), header({ isPrivate: true }));
    expect(await discover(root, 'session-1', claude)).toMatchObject({ isPrivate: true });
    await writeFile(join(dir, 'session.jsonl.corrupt-1'), JSON.stringify({ id: 'session-1', isPrivate: true }));
    expect(await discover(root, 'session-1', claude)).toMatchObject({ isPrivate: true });
    await writeFile(join(dir, 'session.jsonl.corrupt-1'), header({ sdkSessionId: '87654321-1234-1234-1234-123456789abc', isPrivate: false }));
    expect(await discover(root, 'session-1', claude)).toMatchObject({ isPrivate: true });
  });
  test('new full and header temp files contribute privacy evidence to an SDK recovery', async () => {
    const { root, dir } = await fixture();
    await writeFile(join(dir, 'session.jsonl'), header({ isPrivate: false }));
    await writeFile(join(dir, 'session.jsonl.corrupt-1'), 'incomplete');
    const full = 'session.jsonl.1234.0123456789ab.tmp';
    const patch = 'session.jsonl.header.1234.abcdef012345.tmp';
    await writeFile(join(dir, full), header({ isPrivate: true }));
    expect(await discover(root, 'session-1', claude)).toMatchObject({ isPrivate: true, privacyEvidence: 'private-or-conflicting' });
    await writeFile(join(dir, full), header({ isPrivate: false }));
    await writeFile(join(dir, patch), header({ isPrivate: true }));
    expect(await discover(root, 'session-1', claude)).toMatchObject({ isPrivate: true, privacyEvidence: 'private-or-conflicting' });
  });
  test('refuses symlinked headers and session directories', async () => {
    const { root, dir } = await fixture();
    await writeFile(join(root, 'external'), header());
    await symlink(join(root, 'external'), join(dir, 'session.jsonl.tmp'));
    expect((await discover(root, 'session-1', claude)).outcome).toBe('unavailable');
    await symlink(dir, join(root, 'sessions', 'session-2'));
    expect((await discover(root, 'session-2', claude)).outcome).toBe('unavailable');
  });
});
