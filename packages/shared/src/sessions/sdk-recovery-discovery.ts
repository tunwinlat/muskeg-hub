import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { withVerifiedReadFile } from '../agent/core/verified-read.ts';
import { expandPath } from '../utils/paths.ts';
import { getWorkspaceSessionsPath } from '../workspaces/storage.ts';
import { isCanonicalSessionQuarantine, isSessionQuarantineName, isSessionTempName, SESSION_FILE_NAME } from './recovery.ts';
import { isClaudeSdkSessionId } from './sdk-transcript-file.ts';
import { isValidSessionId } from './validation.ts';

const MAX_HEADER_BYTES = 256 * 1024;
type Header = Record<string, unknown>;
type HeaderRead = { state: 'valid'; header: Header } | { state: 'missing' | 'empty' | 'malformed' | 'unreadable' };
export type SdkRecoveryDiscovery =
  | { outcome: 'candidate'; sessionId: string; sdkSessionId: string; sdkCwd: string; isPrivate: boolean; privacyEvidence: 'private-or-conflicting' | 'no-private-evidence'; name?: string; createdAt?: number; lastUsedAt?: number }
  | { outcome: 'unsupported-backend'; isPrivate: boolean }
  | { outcome: 'unavailable' };

async function readHeader(path: string, sessionId: string): Promise<HeaderRead> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) return { state: 'unreadable' };
    return await withVerifiedReadFile(path, async ({ handle, stats }) => {
      if (stats.nlink !== 1n) return { state: 'unreadable' } as HeaderRead;
      const buf = Buffer.alloc(MAX_HEADER_BYTES + 1);
      let size = 0;
      while (size < buf.length) {
        const { bytesRead } = await handle.read(buf, size, buf.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
        if (buf.subarray(0, size).includes(10)) break;
      }
      const after = await handle.stat({ bigint: true });
      if (after.mtimeNs !== stats.mtimeNs || after.ctimeNs !== stats.ctimeNs || after.size !== stats.size) return { state: 'unreadable' } as HeaderRead;
      if (!size) return { state: 'empty' } as HeaderRead;
      const newline = buf.subarray(0, size).indexOf(10);
      if (newline < 0 && size > MAX_HEADER_BYTES) return { state: 'malformed' } as HeaderRead;
      try {
        const value: unknown = JSON.parse(buf.subarray(0, newline < 0 ? size : newline).toString('utf8'));
        if (!value || typeof value !== 'object' || Array.isArray(value) || (value as Header).id !== sessionId) return { state: 'malformed' } as HeaderRead;
        return { state: 'valid', header: value as Header } as HeaderRead;
      } catch { return { state: 'malformed' } as HeaderRead; }
    }, { checkPath(canonical) { if (canonical !== path) throw new Error('Invalid header location'); } });
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

/** Read-only header discovery. The caller resolves the stored connection; unknown must return unknown. */
export async function discoverSdkRecoveryHeader(
  workspaceRoot: string, sessionId: string,
  resolveBackend: (header: Readonly<Header>) => 'claude' | 'other' | 'unknown' | Promise<'claude' | 'other' | 'unknown'>,
): Promise<SdkRecoveryDiscovery> {
  const unavailable: SdkRecoveryDiscovery = { outcome: 'unavailable' };
  if (!isValidSessionId(sessionId)) return unavailable;
  try {
    const root = await realpath(workspaceRoot);
    const sessions = join(root, 'sessions');
    if (await realpath(getWorkspaceSessionsPath(root)) !== sessions) return unavailable;
    const dir = join(sessions, sessionId);
    if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) return unavailable;
    const names = await readdir(dir);
    const quarantines = names.filter(isSessionQuarantineName).sort();
    const temporary = names.filter(isSessionTempName).sort();
    const main = await readHeader(join(dir, SESSION_FILE_NAME), sessionId);
    if (main.state === 'unreadable' || (main.state === 'valid' && !quarantines.some(isCanonicalSessionQuarantine))) return unavailable;
    const headers: HeaderRead[] = [main];
    for (const name of [...temporary, ...quarantines]) {
      const header = await readHeader(join(dir, name), sessionId);
      // A concurrent save or quarantine may have moved the privacy evidence we just enumerated.
      if (header.state === 'missing') return unavailable;
      headers.push(header);
    }
    const after = (await readdir(dir)).filter(name => isSessionTempName(name) || isSessionQuarantineName(name)).sort();
    const before = [...temporary, ...quarantines].sort();
    if (after.length !== before.length || after.some((name, index) => name !== before[index])) return unavailable;
    const validHeaders = headers.filter((entry): entry is { state: "valid"; header: Header } => entry.state === "valid").map(entry => entry.header);
    const bindings = new Set(validHeaders.map(header => header.sdkSessionId).filter((id): id is string => typeof id === "string" && id.length > 0));
    const connections = new Set(validHeaders.map(header => header.llmConnection).filter((value): value is string => typeof value === 'string' && value.length > 0));
    const cwds = new Set(validHeaders.flatMap(header => [header.sdkCwd, header.workingDirectory]).filter((value): value is string => typeof value === 'string' && value.length > 0));
    // Keep explicit evidence separate from the conservative fallback for missing flags.
    const privateOrConflicting = bindings.size > 1 || connections.size > 1 || cwds.size > 1 || validHeaders.length === 0 || validHeaders.some(header => header.isPrivate !== undefined && header.isPrivate !== false);
    const isPrivate = privateOrConflicting || validHeaders.some(header => header.isPrivate !== false);
    for (const entry of headers) {
      if (entry.state === 'unreadable') return unavailable;
      if (entry.state !== 'valid') continue;
      const header = entry.header;
      if (typeof header.sdkSessionId !== 'string' || !header.sdkSessionId) continue;
      const backend = await resolveBackend(header);
      if (backend === 'other') return { outcome: 'unsupported-backend', isPrivate };
      if (backend !== 'claude') return unavailable;
      if (!isClaudeSdkSessionId(header.sdkSessionId)) continue;
      const cwd = header.sdkCwd ?? header.workingDirectory ?? dir;
      if (typeof cwd !== 'string') return unavailable;
      const sdkCwd = expandPath(cwd);
      if (!isAbsolute(sdkCwd) || sdkCwd.includes('\0')) return unavailable;
      return { outcome: 'candidate', sessionId, sdkSessionId: header.sdkSessionId, sdkCwd,
        isPrivate, privacyEvidence: privateOrConflicting ? 'private-or-conflicting' : 'no-private-evidence',
        ...(typeof header.name === 'string' ? { name: header.name } : {}),
        ...(typeof header.createdAt === 'number' && Number.isFinite(header.createdAt) ? { createdAt: header.createdAt } : {}),
        ...(typeof header.lastUsedAt === 'number' && Number.isFinite(header.lastUsedAt) ? { lastUsedAt: header.lastUsedAt } : {}) };
    }
    return unavailable;
  } catch { return unavailable; }
}
