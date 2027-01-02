/** Recover interrupted session writes while preserving their original bytes (#185, #187). */
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, readSync, renameSync, unlinkSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, join } from 'node:path';
import { isLikelyEvicted, SESSION_HEADER_MAX_BYTES } from './jsonl.ts';
import { isAtomicWriteInFlight } from '../utils/atomic-replace.ts';
import { mayBeLive, tryClaimSessionPublication } from './session-publication.ts';

export const SESSION_FILE_NAME = 'session.jsonl';
export const SESSION_TMP_SUFFIX = '.tmp';
export const SESSION_HEADER_TMP_SUFFIX = '.header.tmp';
export const SESSION_CORRUPT_INFIX = '.corrupt-';

const LEGACY_TEMPS = new Set([SESSION_FILE_NAME + SESSION_TMP_SUFFIX, SESSION_FILE_NAME + SESSION_HEADER_TMP_SUFFIX]);
const UNIQUE_TEMP = /^session\.jsonl(?:\.header)?\.([1-9]\d{0,9})\.[a-f0-9]{12}\.tmp$/;
const UNPUBLISHED_TEMP = /^session\.jsonl\.unpublished-[1-9]\d*-[a-f0-9]{12}\.tmp$/;
export const LEGACY_TEMP_GRACE_MS = 60_000;
// Limit exceptional recovery reads. A candidate beyond these limits is retained, not promoted.
const MAX_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_CANDIDATE_BYTES = 128 * 1024 * 1024;

export function isSessionTempName(name: string): boolean {
  return LEGACY_TEMPS.has(name) || UNIQUE_TEMP.test(name);
}

export function isSessionQuarantineName(name: string): boolean {
  return name.startsWith(SESSION_FILE_NAME + SESSION_CORRUPT_INFIX);
}

export function isCanonicalSessionQuarantine(name: string): boolean {
  // Legacy quarantines did not distinguish the original canonical file from failed writes.
  return isSessionQuarantineName(name) && !name.endsWith('-write');
}

export function isSessionPersistenceFile(name: string): boolean {
  return name === SESSION_FILE_NAME || isSessionRecoverySidecar(name) || isSessionTeamWaitSidecar(name);
}

export function isSessionTeamWaitSidecar(name: string): boolean {
  return /^(?:\.)?session\.jsonl\.team-wait(?:\.|$)/.test(name);
}

export function isSessionRecoverySidecar(name: string): boolean {
  return isSessionTempName(name) || isSessionQuarantineName(name)
    || UNPUBLISHED_TEMP.test(name)
    || /^\.recovery-[a-f0-9-]{36}\.tmp$/.test(name);
}

function mightBeActive(name: string, stats: Stats, now: number): boolean {
  const pid = UNIQUE_TEMP.exec(name)?.[1];
  if (!pid) return now - stats.mtimeMs < LEGACY_TEMP_GRACE_MS;
  return mayBeLive(Number(pid));
}

export interface SessionRecoveryResult {
  outcome: 'none' | 'recovered' | 'quarantined';
  quarantined: string[];
}

type SessionHeaderState = 'valid' | 'invalid' | 'missing' | 'unreadable';

interface Candidate {
  name: string;
  state: SessionHeaderState;
  mtimeMs: number;
  complete?: boolean;
}

export type Action = { op: 'quarantine' | 'promote'; name: string };

/** A committed header stays authoritative. Uncommitted bytes are preserved under quarantine names. */
export function planSessionRecovery(main: SessionHeaderState, candidates: Candidate[]): Action[] {
  if (main === 'unreadable' || candidates.some(c => c.state === 'unreadable')) return [];
  const best = main === 'valid' ? undefined : candidates
    .filter(c => c.state === 'valid' && c.complete)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))[0];
  const actions: Action[] = [];
  if (best && main === 'invalid') actions.push({ op: 'quarantine', name: SESSION_FILE_NAME });
  if (best) actions.push({ op: 'promote', name: best.name });
  for (const candidate of candidates) {
    if (candidate !== best) actions.push({ op: 'quarantine', name: candidate.name });
  }
  return actions;
}

function statIfPresent(path: string): Stats | undefined {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function sameFile(before: Stats | undefined, after: Stats | undefined): boolean {
  if (!before || !after) return before === after;
  return before.dev === after.dev && before.ino === after.ino && before.mode === after.mode
    && before.size === after.size && before.mtimeMs === after.mtimeMs;
}

function restrictSidecarMode(path: string, stats: Stats): Stats | undefined {
  if (process.platform === 'win32' || !stats.isFile() || stats.nlink !== 1 || (stats.mode & 0o7177) === 0) return stats;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!sameFile(stats, opened) || stats.ctimeMs !== opened.ctimeMs || opened.nlink !== 1) return undefined;
    fchmodSync(fd, opened.mode & 0o600);
    return fstatSync(fd);
  } finally {
    closeSync(fd);
  }
}

interface Inspection {
  state: SessionHeaderState;
  complete?: boolean;
  privateEvidence?: boolean;
}

function inspect(path: string, stats: Stats | undefined, sessionId: string, checkBody = false): Inspection {
  if (!stats) return { state: 'missing' };
  if (!stats.isFile() || stats.nlink !== 1) return { state: 'invalid' };
  if (isLikelyEvicted(stats)) return { state: 'unreadable' };

  let fd: number | undefined;
  let header: Record<string, unknown> | undefined;
  let messages = 0;
  let complete = false;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || !sameFile(stats, opened) || stats.ctimeMs !== opened.ctimeMs) return { state: 'unreadable' };

    const chunk = Buffer.allocUnsafe(64 * 1024);
    let parts: Buffer[] = [];
    let lineBytes = 0;
    let position = 0;
    while (position < stats.size) {
      const bytesRead = readSync(fd, chunk, 0, Math.min(chunk.length, stats.size - position), position);
      if (bytesRead === 0) break;
      position += bytesRead;
      for (let start = 0; start < bytesRead;) {
        const newline = chunk.indexOf(10, start);
        const ended = newline !== -1 && newline < bytesRead;
        const end = ended ? newline : bytesRead;
        lineBytes += end - start;
        if (lineBytes > (header ? MAX_MESSAGE_BYTES : SESSION_HEADER_MAX_BYTES)) {
          return header ? { state: 'valid', privateEvidence: isPrivate(header) } : { state: 'unreadable' };
        }
        const part = chunk.subarray(start, end);
        const eof = !ended && position === stats.size;
        if (!ended && !eof) {
          parts.push(Buffer.from(part));
          break;
        }
        const line = (parts.length ? Buffer.concat([...parts, part], lineBytes) : part).toString('utf8').trim();
        start = end + 1;
        parts = [];
        lineBytes = 0;
        if (!header) {
          const value = parseObject(line);
          if (!value || typeof value.id !== 'string') return { state: 'invalid' };
          // Treat a valid committed header for another ID as unknown. Keep the canonical file in place.
          if (value.id !== sessionId) return { state: checkBody ? 'invalid' : 'unreadable' };
          header = value;
          if (!checkBody || stats.size > MAX_CANDIDATE_BYTES) {
            return { state: 'valid', privateEvidence: isPrivate(header) };
          }
        } else if (line) {
          if (!parseObject(line)) return { state: 'valid', privateEvidence: isPrivate(header) };
          messages++;
        }
        // Older JSONL without a final newline can be proven complete by its exact message count.
        const expected = header.messageCount;
        const countMatches = Number.isSafeInteger(expected) && expected === messages;
        complete = (ended && (expected === undefined || countMatches)) || (eof && countMatches);
      }
    }
    const after = fstatSync(fd);
    if (!sameFile(opened, after) || opened.ctimeMs !== after.ctimeMs) return { state: 'unreadable' };
    if (header) return { state: 'valid', complete: position === stats.size && complete, privateEvidence: isPrivate(header) };
    return { state: 'invalid' };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable' };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parseObject(line: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch { /* incomplete or malformed JSONL record */ }
}

function isPrivate(header: Record<string, unknown>): boolean {
  return header.isPrivate !== undefined && header.isPrivate !== false;
}

const recovering = new Set<string>();

/** Tests only: runs immediately before rechecking the identity for a filesystem action. */
export const recoveryTestHooks: { beforeAction?: (op: Action['op'], name: string) => void } = {};

function syncPromotion(sessionDir: string): boolean {
  if (process.platform === 'win32') return true;
  try {
    const fd = openSync(sessionDir, 'r');
    try { fsyncSync(fd); }
    finally { closeSync(fd); }
    return true;
  } catch {
    // The canonical link exists. Keep the temporary link until the publication is durable.
    return false;
  }
}

/** Recover one folder before reading its header. Folders without temp files need only a listing. */
export function recoverSessionFolder(sessionDir: string): SessionRecoveryResult {
  const result: SessionRecoveryResult = { outcome: 'none', quarantined: [] };
  const jsonlFile = join(sessionDir, SESSION_FILE_NAME);
  if (recovering.has(sessionDir) || isAtomicWriteInFlight(jsonlFile)) return result;
  recovering.add(sessionDir);
  let release: (() => void) | undefined;
  try {
    const initial = readdirSync(sessionDir);
    if (!initial.some(isSessionTempName) && !initial.some(isCanonicalSessionQuarantine)) return result;
    release = tryClaimSessionPublication(sessionDir);
    if (!release) return result;
    const names = readdirSync(sessionDir);
    const now = Date.now();
    let present = names.filter(isSessionTempName).flatMap(name => {
      const stats = statIfPresent(join(sessionDir, name));
      return stats ? [{ name, stats }] : [];
    });
    // A live candidate may be the only complete snapshot. Wait for it to commit or its owner to exit.
    if (present.some(c => mightBeActive(c.name, c.stats, now))) return result;

    const sessionId = basename(sessionDir);
    let mainStats = statIfPresent(jsonlFile);
    // A process can die after publishing the link and before removing its temporary name.
    if (mainStats?.isFile() && mainStats.nlink === 2) {
      const alias = present.find(c => sameFile(mainStats, c.stats))?.name
        ?? names.filter(isCanonicalSessionQuarantine).find(name => sameFile(mainStats, statIfPresent(join(sessionDir, name))));
      if (alias && syncPromotion(sessionDir)) {
        const path = join(sessionDir, alias);
        if (!sameFile(mainStats, statIfPresent(jsonlFile)) || !sameFile(mainStats, statIfPresent(path))) return result;
        unlinkSync(path);
        mainStats = statIfPresent(jsonlFile);
        present = present.filter(c => c.name !== alias);
        result.outcome = 'recovered';
      }
    }
    if (!present.length) return result;
    const main = mainStats && (!mainStats.isFile() || mainStats.nlink !== 1)
      ? { state: 'unreadable' as const } : inspect(jsonlFile, mainStats, sessionId);
    const candidates = present.map(candidate => ({
      ...candidate,
      ...inspect(join(sessionDir, candidate.name), candidate.stats, sessionId, main.state !== 'valid'),
      mtimeMs: candidate.stats.mtimeMs,
    }));
    const actions = planSessionRecovery(main.state, candidates);
    const promotion = actions.find(action => action.op === 'promote');
    if (promotion && !candidates.find(c => c.name === promotion.name)?.privateEvidence) {
      // Never expose the contents of a fallback snapshot under a weaker privacy classification.
      if (candidates.some(c => c.privateEvidence)) return result;
      for (const name of names.filter(isSessionQuarantineName)) {
        const path = join(sessionDir, name);
        const evidence = inspect(path, statIfPresent(path), sessionId);
        if (evidence.privateEvidence || evidence.state === 'unreadable') return result;
      }
    }

    for (const action of actions) {
      const path = join(sessionDir, action.name);
      const isMain = action.name === SESSION_FILE_NAME;
      let expected = isMain ? mainStats : present.find(c => c.name === action.name)?.stats;
      recoveryTestHooks.beforeAction?.(action.op, action.name);
      const current = statIfPresent(path);
      if (!sameFile(expected, current) || expected?.ctimeMs !== current?.ctimeMs) break;
      if (!current) break;
      expected = restrictSidecarMode(path, current);
      const ready = statIfPresent(path);
      if (!expected || !sameFile(expected, ready) || expected.ctimeMs !== ready?.ctimeMs) break;
      if (action.op === 'quarantine') {
        const target = join(sessionDir, `${SESSION_FILE_NAME}${SESSION_CORRUPT_INFIX}${now}-${randomBytes(12).toString('hex')}${isMain ? '' : '-write'}`);
        renameSync(path, target);
        result.quarantined.push(target);
        if (result.outcome === 'none') result.outcome = 'quarantined';
        if (isMain && !sameFile(expected, statIfPresent(target))) {
          // A writer committed between the final check and rename. Restore that generation if the
          // canonical name is still free. Either way its bytes remain preserved.
          linkSync(target, jsonlFile);
          if (syncPromotion(sessionDir)) unlinkSync(target);
          break;
        }
      } else {
        // Atomic no-replace publication: a writer can commit at any point between the check and link.
        linkSync(path, jsonlFile);
        result.outcome = 'recovered';
        if (syncPromotion(sessionDir) && sameFile(expected, statIfPresent(path))) unlinkSync(path);
      }
    }
    return result;
  } catch {
    // Changed paths, access errors and filesystems without hard links all leave the bytes on disk.
    return result;
  } finally {
    release?.();
    recovering.delete(sessionDir);
  }
}

export async function recoverSessionFolderAsync(sessionDir: string): Promise<SessionRecoveryResult> {
  const names = await readdir(sessionDir).catch(() => []);
  return names.some(name => isSessionTempName(name) || isCanonicalSessionQuarantine(name))
    ? recoverSessionFolder(sessionDir) : { outcome: 'none', quarantined: [] };
}
