import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { withVerifiedReadFile } from '../agent/core/verified-read.ts';
import { MAX_SDK_TRANSCRIPT_BYTES, parseSdkTranscript, UnsupportedSdkLineageError } from './sdk-transcript-parser.ts';

const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_SLUG_PREFIX_LENGTH = 200;

export function isClaudeSdkSessionId(id: unknown): id is string {
  return typeof id === 'string' && id.length === 36 && CLAUDE_SESSION_ID.test(id);
}

/** Mirrors the Claude SDK project slug, including the suffix used for long paths. */
export function encodeClaudeProjectCwd(cwd: string): string {
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length <= PROJECT_SLUG_PREFIX_LENGTH) return slug;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) hash = (Math.imul(31, hash) + cwd.charCodeAt(i)) | 0;
  return `${slug.slice(0, PROJECT_SLUG_PREFIX_LENGTH)}-${Math.abs(hash).toString(36)}`;
}

async function expectedTranscriptPath(id: string, sdkCwd: string, home: string) {
  if (!isClaudeSdkSessionId(id) || !isAbsolute(sdkCwd) || sdkCwd.includes('\0')) {
    throw new Error('Invalid Claude transcript location');
  }
  const configuredCwd = resolve(sdkCwd);
  const canonicalCwd = await realpath(configuredCwd).catch(() => configuredCwd);
  const cwd = process.platform === 'darwin' ? canonicalCwd.normalize('NFC') : canonicalCwd;
  const root = join(await realpath(home), '.claude', 'projects');
  return join(root, encodeClaudeProjectCwd(cwd), `${id}.jsonl`);
}

/** Check the exact canonical transcript without reading its contents. */
export async function hasClaudeSdkTranscript(id: string, sdkCwd: string, home = homedir()): Promise<boolean> {
  try {
    const expected = await expectedTranscriptPath(id, sdkCwd, home);
    return await withVerifiedReadFile(expected, async ({ stats }) => stats.nlink === 1n, {
      checkPath(canonical) {
        if (canonical !== expected) throw new Error('Invalid Claude transcript location');
      },
    });
  } catch {
    return false;
  }
}

/** The home override is for synthetic fixtures. No path or contents escape on failure. */
export async function readClaudeSdkTranscript(id: string, sdkCwd: string, home = homedir()) {
  try {
    const expected = await expectedTranscriptPath(id, sdkCwd, home);
    return await withVerifiedReadFile(expected, async ({ handle, stats }) => {
      if (stats.nlink !== 1n || stats.size > BigInt(MAX_SDK_TRANSCRIPT_BYTES)) {
        throw new Error('Invalid Claude transcript file');
      }
      const size = Number(stats.size);
      const buffer = Buffer.alloc(size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (offset !== size || after.ctimeNs !== stats.ctimeNs || after.mtimeNs !== stats.mtimeNs) {
        throw new Error('Claude transcript changed during recovery');
      }
      return parseSdkTranscript(buffer.subarray(0, offset), id);
    }, {
      checkPath(canonical) {
        // The SDK ID and directory must both match exactly. No alternate transcript is a fallback.
        if (canonical !== expected) throw new Error('Invalid Claude transcript location');
      },
    });
  } catch (error) {
    if (error instanceof UnsupportedSdkLineageError) throw error;
    throw new Error('The agent transcript could not be read. Nothing was changed.');
  }
}
