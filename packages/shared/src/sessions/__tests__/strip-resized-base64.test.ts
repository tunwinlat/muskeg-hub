import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { StoredAttachment } from '@craft-agent/core/types';
import { readSessionJsonl, readSessionMessages, writeSessionJsonl } from '../jsonl.ts';
import { stripResizedBase64, stripResizedBase64InPlace } from '../strip-resized-base64.ts';
import { readFileAttachment } from '../../utils/files.ts';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strip-resized-'));
  tempDirs.push(dir);
  return dir;
}

// 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const RESIZED = 'R'.repeat(4096);

function attachment(overrides: Partial<StoredAttachment> = {}): StoredAttachment {
  return {
    id: 'a1',
    type: 'image',
    name: 'shot.png',
    mimeType: 'image/png',
    size: 10,
    storedPath: '/path/to/shot.png',
    thumbnailBase64: 'THUMB',
    wasResized: true,
    resizedBase64: RESIZED,
    ...overrides,
  } as StoredAttachment;
}

describe('stripResizedBase64', () => {
  it('drops only resizedBase64 and keeps the thumbnail and the file reference', () => {
    const [stripped] = stripResizedBase64([attachment()]);
    expect(stripped).not.toHaveProperty('resizedBase64');
    expect(stripped).toMatchObject({ thumbnailBase64: 'THUMB', storedPath: '/path/to/shot.png', wasResized: true });
  });

  it('does not mutate its input, so a caller that still holds it can use it', () => {
    const input = [attachment()];
    const out = stripResizedBase64(input);
    expect(out).not.toBe(input);
    expect(input[0]!.resizedBase64).toBe(RESIZED);
  });

  it('returns the same array when nothing carries the field, and passes undefined through', () => {
    const input = [attachment({ resizedBase64: undefined }), { ...attachment(), id: 'a2' }];
    for (const a of input) delete (a as { resizedBase64?: string }).resizedBase64;
    expect(stripResizedBase64(input)).toBe(input);
    expect(stripResizedBase64(undefined)).toBeUndefined();
    expect(stripResizedBase64([])).toEqual([]);
  });

  it('strips in place for a freshly parsed message, and ignores messages without attachments', () => {
    const message = { id: 'm', type: 'user', content: 'hi', attachments: [attachment(), attachment({ id: 'a2' })] };
    stripResizedBase64InPlace(message as never);
    expect(message.attachments.some((a) => 'resizedBase64' in a)).toBe(false);
    const withoutFiles: { id: string; type: string; content: string; attachments?: StoredAttachment[] } = { id: 'n', type: 'user', content: 'no files' };
    expect(stripResizedBase64InPlace(withoutFiles)).toBe(withoutFiles);
    expect(withoutFiles).toEqual({ id: 'n', type: 'user', content: 'no files' });
  });
});

describe('loading session.jsonl written before resizedBase64 was dropped', () => {
  function writeOldSession(dir: string): string {
    const sessionFile = join(dir, 'session.jsonl');
    const header = {
      id: 'old', workspaceRootPath: dir, createdAt: 1, lastUsedAt: 1, messageCount: 2,
      tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
    };
    const user = { id: 'u1', type: 'user', content: 'look', timestamp: 1, attachments: [attachment({ storedPath: join(dir, 'attachments', 'shot.png') })] };
    const assistant = { id: 'a1', type: 'assistant', content: 'ok', timestamp: 2 };
    writeFileSync(sessionFile, [header, user, assistant].map((l) => JSON.stringify(l)).join('\n') + '\n');
    return sessionFile;
  }

  it('readSessionJsonl and readSessionMessages return messages without the field', () => {
    const dir = tempDir();
    const file = writeOldSession(dir);
    expect(readFileSync(file, 'utf-8')).toContain(RESIZED); // the fixture really is an old file

    for (const messages of [readSessionJsonl(file)!.messages, readSessionMessages(file)]) {
      const attachments = messages[0]!.attachments!;
      expect(attachments).toHaveLength(1);
      expect(attachments[0]).not.toHaveProperty('resizedBase64');
      expect(attachments[0]!.thumbnailBase64).toBe('THUMB');
    }
  });

  it('the next write drops the field from the file', () => {
    const dir = tempDir();
    const file = writeOldSession(dir);
    writeSessionJsonl(file, readSessionJsonl(file)!);
    expect(readFileSync(file, 'utf-8')).not.toContain(RESIZED);
    expect(readFileSync(file, 'utf-8')).toContain('THUMB');
  });

  it('a branched or resumed session still has what it needs to send the image again', () => {
    // Model input is rebuilt from the file at attachment.storedPath, never from stored base64.
    const dir = tempDir();
    const sourceDir = join(dir, 'source');
    const branchDir = join(dir, 'branch');
    for (const d of [sourceDir, branchDir]) {
      mkdirSync(join(d, 'attachments'), { recursive: true });
    }
    const sourceFile = join(sourceDir, 'session.jsonl');
    writeFileSync(join(sourceDir, 'attachments', 'shot.png'), PNG_1X1);
    writeFileSync(
      sourceFile,
      [
        { id: 'old', workspaceRootPath: dir, createdAt: 1, lastUsedAt: 1, messageCount: 1,
          tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } },
        { id: 'u1', type: 'user', content: 'look', timestamp: 1, attachments: [attachment({ storedPath: join(sourceDir, 'attachments', 'shot.png') })] },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    );

    // Resume: load from disk. Branch: copy the loaded messages into a new session whose folder
    // holds the same attachment file (as the session manager does, re-pointing the paths).
    const resumed = readSessionJsonl(sourceFile)!;
    writeFileSync(join(branchDir, 'attachments', 'shot.png'), PNG_1X1);
    const branched = {
      ...resumed,
      id: 'branch',
      messages: resumed.messages.map((m) => JSON.parse(JSON.stringify(m).replaceAll(sourceDir, branchDir))),
    };
    const branchFile = join(branchDir, 'session.jsonl');
    writeSessionJsonl(branchFile, branched);
    const reloaded = readSessionJsonl(branchFile)!;

    for (const session of [resumed, reloaded]) {
      const stored = session.messages[0]!.attachments![0]!;
      expect(stored).not.toHaveProperty('resizedBase64');
      const rebuilt = readFileAttachment(stored.storedPath);
      expect(rebuilt?.type).toBe('image');
      expect(rebuilt?.base64).toBe(PNG_1X1.toString('base64'));
    }
  });
});
