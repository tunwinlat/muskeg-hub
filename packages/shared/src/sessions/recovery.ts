/**
 * Startup recovery of leftover session temp files (issue #185).
 *
 * Session writes go through a temp file that is renamed over `session.jsonl`
 * (`utils/atomic-replace.ts`). A process killed mid-write can leave the temp file behind, and
 * older builds deleted `session.jsonl` before the rename, so the temp file could be the only copy
 * of a transcript. Deleting it at startup (the old behavior) then lost the session for good.
 *
 * Per session folder, with `session.jsonl.tmp` (a full-session write) and
 * `session.jsonl.header.tmp` (a header patch) as candidates:
 *  - no candidate: nothing to do (the usual case; costs two metadata lookups)
 *  - `session.jsonl` has a valid header: it is the committed copy; the candidates are removed
 *  - `session.jsonl` is missing or invalid: the newest candidate with a valid header is moved into
 *    place (an invalid `session.jsonl` is first set aside); every other candidate is set aside
 *  - nothing is deleted when no valid `session.jsonl` exists: files that can't be used are renamed
 *    to `session.jsonl.corrupt-<timestamp>-<random>` (a name that is free, checked right before
 *    the rename), so they can be inspected or repaired by hand
 *  - a file that can't be read at all (I/O error, cloud-evicted) leaves the folder untouched
 *  - only regular files are ever promoted: a temp file that is a symlink (or anything else) is
 *    set aside by renaming it, which moves the link, never what it points to
 *  - a folder whose `session.jsonl` is being written by this process is skipped
 *  - the decision and the actions run without yielding, each action re-checks its file's identity
 *    (inode, size, mtime), and a folder already being recovered is skipped
 */

import { lstatSync, renameSync, unlinkSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { inspectSessionHeaderFile, type SessionHeaderState } from './jsonl.ts';
import { isAtomicWriteInFlight } from '../utils/atomic-replace.ts';
import { debug } from '../utils/debug.ts';

export const SESSION_FILE_NAME = 'session.jsonl';
/** Temp file of a full session write. */
export const SESSION_TMP_SUFFIX = '.tmp';
/** Temp file of a header patch (`rewriteSessionHeader`). */
export const SESSION_HEADER_TMP_SUFFIX = '.header.tmp';
/** Prefix (after `session.jsonl`) of files set aside by recovery: `session.jsonl.corrupt-<ms>`. */
export const SESSION_CORRUPT_INFIX = '.corrupt-';

const CANDIDATE_SUFFIXES = [SESSION_TMP_SUFFIX, SESSION_HEADER_TMP_SUFFIX] as const;

export type SessionRecoveryOutcome =
  | 'none'          // no temp file, or nothing safe to do
  | 'removed-tmp'   // session.jsonl is valid; leftover temp file(s) removed
  | 'recovered'     // a temp file was moved into place as session.jsonl
  | 'quarantined';  // unusable files were set aside as .corrupt-*; no session.jsonl was restored

export interface SessionRecoveryResult {
  outcome: SessionRecoveryOutcome;
  /** Files set aside, as paths of their new names. */
  quarantined: string[];
}

interface Candidate {
  name: string;
  state: SessionHeaderState;
  mtimeMs: number;
}

export type Action =
  | { op: 'remove'; name: string }
  | { op: 'quarantine'; name: string }
  | { op: 'promote'; name: string };

/** Decide what to do from what was found. Pure: no file system access. */
export function planSessionRecovery(main: SessionHeaderState, candidates: Candidate[]): Action[] {
  if (candidates.length === 0) return [];
  // A file we couldn't read may be fine: touching any of the folder could lose it
  if (main === 'unreadable' || candidates.some(c => c.state === 'unreadable')) return [];

  if (main === 'valid') {
    return candidates.map(c => ({ op: 'remove', name: c.name }));
  }

  const usable = candidates
    .filter(c => c.state === 'valid')
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const best = usable[0];
  const actions: Action[] = [];
  if (best && main === 'invalid') actions.push({ op: 'quarantine', name: SESSION_FILE_NAME });
  if (best) actions.push({ op: 'promote', name: best.name });
  for (const c of candidates) {
    if (c !== best) actions.push({ op: 'quarantine', name: c.name });
  }
  return actions;
}

function candidateNames(): string[] {
  return CANDIDATE_SUFFIXES.map(suffix => SESSION_FILE_NAME + suffix);
}

/** Never reuses a name: a random part, and the name is checked to be free right before the rename. */
function newQuarantinePath(sessionDir: string, stamp: number): string {
  for (;;) {
    const target = join(sessionDir, `${SESSION_FILE_NAME}${SESSION_CORRUPT_INFIX}${stamp}-${randomBytes(3).toString('hex')}`);
    if (!lstatOrNull(target)) return target;
  }
}

function describe(actions: Action[]): SessionRecoveryOutcome {
  if (actions.some(a => a.op === 'promote')) return 'recovered';
  if (actions.some(a => a.op === 'quarantine')) return 'quarantined';
  if (actions.some(a => a.op === 'remove')) return 'removed-tmp';
  return 'none';
}

function logOutcome(sessionDir: string, outcome: SessionRecoveryOutcome, promoted: string | undefined, quarantined: string[]): void {
  if (outcome === 'recovered') {
    console.warn(`[sessions] Recovered ${sessionDir}: ${promoted} was the newest intact copy and is now ${SESSION_FILE_NAME}` +
      (quarantined.length ? `; set aside ${quarantined.join(', ')}` : ''));
  } else if (outcome === 'quarantined') {
    console.warn(`[sessions] ${sessionDir} has no usable ${SESSION_FILE_NAME}; kept the damaged files as ${quarantined.join(', ')}`);
  } else if (outcome === 'removed-tmp') {
    debug(`[sessions] Removed leftover temp file(s) of a crashed write in ${sessionDir}`);
  }
}

// ---------------------------------------------------------------------------------------------
// File identity
// ---------------------------------------------------------------------------------------------

/** What identifies a file between looking at it and acting on it. */
interface Identity { dev: number; ino: number; mtimeMs: number; size: number; regular: boolean }

function lstatOrNull(path: string): Stats | null {
  try { return lstatSync(path); } catch { return null; }
}

function identityOf(st: Stats | null): Identity | null {
  return st ? { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, regular: st.isFile() } : null;
}

function sameIdentity(a: Identity | null, b: Identity | null): boolean {
  if (!a || !b) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

interface Looked {
  state: SessionHeaderState;
  identity: Identity | null;
}

/**
 * Classify one file by its header. Uses `lstat`, so a symlink is never followed: a main file that
 * is not a regular file is `unreadable` (left alone); a temp file that is not a regular file (a
 * symlink to somewhere else, a directory, a FIFO) is `invalid`, so it is never promoted and only
 * ever renamed (which moves the link, not what it points to) or unlinked. The file is looked at
 * again after its header was read: one that changed meanwhile is `unreadable`.
 */
function look(path: string, kind: 'main' | 'candidate'): Looked {
  const before = identityOf(lstatOrNull(path));
  if (!before) return { state: 'missing', identity: null };
  if (!before.regular) return { state: kind === 'main' ? 'unreadable' : 'invalid', identity: before };
  const state = inspectSessionHeaderFile(path);
  const after = identityOf(lstatOrNull(path));
  if (!sameIdentity(before, after)) return { state: 'unreadable', identity: after };
  return { state, identity: before };
}

// ---------------------------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------------------------

/**
 * Folders being recovered right now in this process. Recovery runs start to finish without yielding
 * to the event loop (the async variant only does its cheap "is there a temp file" check
 * asynchronously), so two runs cannot interleave; this keeps that true if the code is ever split
 * up: a second caller, sync or async, skips a folder that is already being recovered.
 */
const recovering = new Set<string>();

/** Tests only: runs just before each recovery action, so a test can change the folder under it. */
export const recoveryTestHooks: { beforeAction?: (op: Action['op'], name: string) => void } = {};

/**
 * Recover or clean up the temp files of one session folder. Never throws: a failure is logged and
 * leaves the folder as it was. Call before reading the folder's `session.jsonl`.
 *
 * Each action re-checks the file it acts on (same inode, size and mtime as when it was looked at)
 * and stops, leaving the rest of the folder alone, when one changed; a temp file is only ever
 * moved onto `session.jsonl` while that name is still free.
 */
export function recoverSessionFolder(sessionDir: string): SessionRecoveryResult {
  const none: SessionRecoveryResult = { outcome: 'none', quarantined: [] };
  const jsonlFile = join(sessionDir, SESSION_FILE_NAME);
  if (recovering.has(sessionDir)) return none;
  recovering.add(sessionDir);
  try {
    const present = candidateNames().filter(name => lstatOrNull(join(sessionDir, name)));
    if (present.length === 0) return none;
    if (isAtomicWriteInFlight(jsonlFile)) return none;

    const main = look(jsonlFile, 'main');
    const candidates = present
      .map(name => ({ name, ...look(join(sessionDir, name), 'candidate') }))
      .filter(c => c.state !== 'missing');

    const actions = planSessionRecovery(main.state, candidates.map(c => ({
      name: c.name, state: c.state, mtimeMs: c.identity?.mtimeMs ?? 0,
    })));
    if (actions.length === 0) return none;

    const expected = new Map<string, Identity | null>([[SESSION_FILE_NAME, main.identity]]);
    for (const c of candidates) expected.set(c.name, c.identity);

    const stamp = Date.now();
    const done: Action[] = [];
    const quarantined: string[] = [];
    let promoted: string | undefined;
    for (const action of actions) {
      const path = join(sessionDir, action.name);
      recoveryTestHooks.beforeAction?.(action.op, action.name);
      if (!sameIdentity(expected.get(action.name) ?? null, identityOf(lstatOrNull(path)))) {
        console.warn(`[sessions] ${path} changed while it was being checked; leaving ${sessionDir} as it is`);
        break;
      }
      if (action.op === 'remove') {
        try { unlinkSync(path); } catch { /* already gone */ }
      } else if (action.op === 'quarantine') {
        const target = newQuarantinePath(sessionDir, stamp);
        renameSync(path, target);
        quarantined.push(target);
        expected.set(action.name, null);
      } else {
        // session.jsonl must still be absent (or already set aside by this run): never replace one
        if (lstatOrNull(jsonlFile)) {
          console.warn(`[sessions] ${jsonlFile} appeared while ${sessionDir} was being recovered; leaving ${action.name} as it is`);
          break;
        }
        renameSync(path, jsonlFile);
        promoted = action.name;
      }
      done.push(action);
    }
    const outcome = describe(done);
    logOutcome(sessionDir, outcome, promoted, quarantined);
    return { outcome, quarantined };
  } catch (error) {
    console.warn(`[sessions] Could not check leftover temp files in ${sessionDir}; left as they are:`, error);
    return none;
  } finally {
    recovering.delete(sessionDir);
  }
}

/**
 * Async {@link recoverSessionFolder}, for the startup listing. The common case, a folder without a
 * temp file, costs two asynchronous `lstat` calls and nothing else; only a folder that has one is
 * handled by the synchronous routine (a few small reads and renames), so the whole decision runs
 * without interleaving with a concurrent `listSessions` on the same folder.
 */
export async function recoverSessionFolderAsync(sessionDir: string): Promise<SessionRecoveryResult> {
  const found = await Promise.all(candidateNames().map(name => lstat(join(sessionDir, name)).then(() => true, () => false)));
  if (!found.some(Boolean)) return { outcome: 'none', quarantined: [] };
  return recoverSessionFolder(sessionDir);
}
