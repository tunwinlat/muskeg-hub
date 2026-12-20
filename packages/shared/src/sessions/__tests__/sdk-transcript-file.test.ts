import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { encodeClaudeProjectCwd, hasClaudeSdkTranscript, readClaudeSdkTranscript } from '../sdk-transcript-file.ts';

const id = '12345678-1234-4123-8123-123456789abc';
const line = JSON.stringify({ type: 'user', sessionId: id, uuid: 'a', parentUuid: null, message: { role: 'user', content: 'Synthetic message' } });
const fixtures: string[] = [];

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'sdk-recovery-'));
  fixtures.push(home);
  const cwd = join(home, 'working-dir');
  await mkdir(cwd);
  const project = join(home, '.claude', 'projects', encodeClaudeProjectCwd(cwd));
  await mkdir(dirname(project), { recursive: true });
  return { home, cwd, project, transcript: join(project, `${id}.jsonl`) };
}

afterAll(async () => {
  for (const directory of fixtures) await rm(directory, { recursive: true, force: true });
});

test('reads the exact synthetic transcript and preserves its valid records before a broken tail', async () => {
  const { home, cwd, project, transcript } = await fixture();
  await mkdir(project);
  await writeFile(transcript, line + '\n{');
  const result = await readClaudeSdkTranscript(id, cwd, home);
  expect(result.records).toHaveLength(1);
  expect(result.incompleteTail).toBeTrue();
});

test('checks exact file existence without parsing even an empty transcript', async () => {
  const { home, cwd, project, transcript } = await fixture();
  await mkdir(project);
  expect(await hasClaudeSdkTranscript(id, cwd, home)).toBeFalse();
  await writeFile(transcript, '');
  expect(await hasClaudeSdkTranscript(id, cwd, home)).toBeTrue();
  expect(await hasClaudeSdkTranscript('../bad', cwd, home)).toBeFalse();
});

test('refuses malformed IDs and reports missing files without disclosing their paths', async () => {
  const { home, cwd } = await fixture();
  for (const candidate of ['../../x', '/absolute', 'x\\relative', 'x\0', id + '\n', id]) {
    await expect(readClaudeSdkTranscript(candidate, cwd, home)).rejects.toThrow(
      'The agent transcript could not be read. Nothing was changed.',
    );
  }
});

test.skipIf(process.platform === 'win32')('refuses symlinked project directories and transcript files', async () => {
  const { home, cwd, project } = await fixture();
  const outside = join(home, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, `${id}.jsonl`), line);
  await symlink(outside, project);
  expect(await hasClaudeSdkTranscript(id, cwd, home)).toBeFalse();
  await expect(readClaudeSdkTranscript(id, cwd, home)).rejects.toThrow('Nothing was changed');

  const second = await fixture();
  await mkdir(second.project);
  await symlink(join(outside, `${id}.jsonl`), second.transcript);
  expect(await hasClaudeSdkTranscript(id, second.cwd, second.home)).toBeFalse();
  await expect(readClaudeSdkTranscript(id, second.cwd, second.home)).rejects.toThrow('Nothing was changed');
});
