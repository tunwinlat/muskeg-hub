/**
 * Crash-safe file replacement.
 *
 * Every helper here follows one rule: the target is never deleted before its replacement is in
 * place. `rename()` replaces an existing file in one step on every platform Node and Bun run on
 * (POSIX `rename(2)`; Windows `MoveFileEx` with `MOVEFILE_REPLACE_EXISTING`), so a process killed
 * at any point leaves either the old file or the new one, never neither.
 *
 * Windows can refuse the rename with EPERM / EBUSY / EACCES while another handle (an antivirus
 * scanner, a file watcher, a reader) holds the target open. That is transient, so the rename is
 * retried a few times with a short, bounded delay. The target is not deleted to get around it: a
 * delete followed by a failed or interrupted rename loses the file (issue #185).
 *
 * Durability: the temp file is fsynced before the rename, so a power loss cannot leave a renamed
 * but empty file; the directory is fsynced after it where the platform allows, so the rename
 * itself survives.
 */

import {
  chmodSync, closeSync, fsyncSync, lstatSync, openSync, renameSync, unlinkSync, writeSync,
} from 'node:fs';
import { chmod, lstat, open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { recordReplacedProtectedFile } from './protected-identities.ts';

/** Errors with which Windows refuses to rename over a file another handle holds open, or a read-only one. */
export const RETRYABLE_REPLACE_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Waits between rename attempts (ms), so at most 5 retries and about 0.4 s in all. */
export const DEFAULT_REPLACE_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200];

/** Directory fsync errors that only mean the platform can't do it (Windows, some network file systems). */
const DIR_FSYNC_IGNORED_CODES = new Set(['EISDIR', 'EPERM', 'EINVAL', 'EACCES', 'ENOTSUP', 'EBADF', 'ENOSYS']);

export interface AtomicReplaceOptions {
  /** Treated as this platform when deciding whether to retry; default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Waits between rename attempts; default {@link DEFAULT_REPLACE_RETRY_DELAYS_MS}. */
  retryDelaysMs?: readonly number[];
  /** Skip the directory fsync after the rename. Default false. */
  skipDirectorySync?: boolean;
  /**
   * Permission bits for the new file when `target` does not exist yet (for example 0o600 for a
   * file that holds settings). Ignored when it exists: the replacement then gets the mode the
   * target has (see {@link replaceFile}).
   */
  mode?: number;
  /** Intersect the replacement's permissions with this mask (e.g. 0600 for session data). */
  modeMask?: number;
}

/** The fs calls the helpers make, replaceable by tests (a crash is simulated by a rename that throws). */
export interface AtomicReplaceOps {
  rename: (from: string, to: string) => Promise<void>;
  renameSync: (from: string, to: string) => void;
  syncDirectory: (dir: string) => Promise<void>;
  syncDirectorySync: (dir: string) => void;
}

const defaultOps: AtomicReplaceOps = {
  rename,
  renameSync,
  syncDirectory: dir => syncDirectory(dir),
  syncDirectorySync: dir => syncDirectorySync(dir),
};
let ops: AtomicReplaceOps = defaultOps;

/** Tests only: replace the rename calls. Returns a function that restores the real ones. */
export function setAtomicReplaceOpsForTests(overrides: Partial<AtomicReplaceOps>): () => void {
  const previous = ops;
  ops = { ...previous, ...overrides };
  return () => { ops = previous; };
}

// ---------------------------------------------------------------------------------------------
// In-flight registry
// ---------------------------------------------------------------------------------------------

const inFlight = new Map<string, number>();

/**
 * Whether this process is writing `target` through these helpers right now. Startup recovery of
 * leftover temp files (`sessions/recovery.ts`) must not touch the temp of a write still going on
 * in this process: the session listing also runs while the app is up.
 */
export function isAtomicWriteInFlight(target: string): boolean {
  return (inFlight.get(target) ?? 0) > 0;
}

/** Mark `target` as being written until the returned function is called (call it once, in `finally`). */
export function beginAtomicWrite(target: string): () => void {
  inFlight.set(target, (inFlight.get(target) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (inFlight.get(target) ?? 1) - 1;
    if (left <= 0) inFlight.delete(target);
    else inFlight.set(target, left);
  };
}

// ---------------------------------------------------------------------------------------------
// Replace
// ---------------------------------------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function shouldRetry(error: unknown, attempt: number, options: AtomicReplaceOptions): number | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  const code = errorCode(error);
  if (!code || !RETRYABLE_REPLACE_CODES.has(code)) return null;
  const delays = options.retryDelaysMs ?? DEFAULT_REPLACE_RETRY_DELAYS_MS;
  return attempt < delays.length ? delays[attempt]! : null;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const MODE_BITS = 0o7777;

/**
 * The mode to keep: that of a regular file at the target. A symlink (or anything else) is not
 * looked through: the rename replaces the link itself with a regular file, which gets the mode of
 * a new file, never that of whatever the link points to.
 */
function regularMode(st: { mode: number; isFile(): boolean }): number | undefined {
  return st.isFile() ? st.mode : undefined;
}

/** The mode the replacement gets: the target's, else `options.mode`, else the temp file's own. */
function modeFor(existing: number | undefined, options: AtomicReplaceOptions): number | undefined {
  if ((options.platform ?? process.platform) === 'win32') return undefined; // only a read-only bit there
  const mode = existing ?? options.mode;
  return mode === undefined ? undefined : mode & (options.modeMask ?? MODE_BITS);
}

/**
 * Warn about a failed directory fsync. The rename already happened, so the new data is in place and
 * readers see it; only its durability across a power loss is in doubt. Throwing would make callers
 * treat a committed write as failed.
 */
function warnDirectorySync(dir: string, error: unknown): void {
  console.warn(`[atomic-replace] The file was replaced, but syncing its directory ${dir} failed:`, error);
}

/**
 * Move a finished temp file over `target` in one step. Never deletes `target`. The temp file first
 * gets the mode `target` has, so a 0600 file stays 0600 whatever the umask; a missing target gets
 * `options.mode` when given. On Windows a refused rename (EPERM / EBUSY / EACCES) is retried a few
 * times; any other failure, or the last refusal, is thrown with `target` untouched. Fsyncs the
 * directory afterwards where supported; a failure of that alone is logged, not thrown.
 */
export async function replaceFile(tmpFile: string, target: string, options: AtomicReplaceOptions = {}): Promise<void> {
  let existing: number | undefined;
  try { existing = regularMode(await lstat(target)); } catch { /* no target yet */ }
  const mode = modeFor(existing, options);
  if (mode !== undefined) await chmod(tmpFile, mode);
  recordReplacedProtectedFile(target); // a protected file's old inode may live on as a hardlink

  for (let attempt = 0; ; attempt++) {
    try {
      await ops.rename(tmpFile, target);
      break;
    } catch (error) {
      const delay = shouldRetry(error, attempt, options);
      if (delay === null) throw error;
      await new Promise<void>(resolveDelay => setTimeout(resolveDelay, delay));
    }
  }
  recordReplacedProtectedFile(target, { afterReplace: true });
  if (!options.skipDirectorySync) {
    try { await ops.syncDirectory(dirname(target)); } catch (error) { warnDirectorySync(dirname(target), error); }
  }
}

/** Synchronous {@link replaceFile}; the retry waits block the thread (at most about 0.4 s). */
export function replaceFileSync(tmpFile: string, target: string, options: AtomicReplaceOptions = {}): void {
  let existing: number | undefined;
  try { existing = regularMode(lstatSync(target)); } catch { /* no target yet */ }
  const mode = modeFor(existing, options);
  if (mode !== undefined) chmodSync(tmpFile, mode);
  recordReplacedProtectedFile(target); // a protected file's old inode may live on as a hardlink

  for (let attempt = 0; ; attempt++) {
    try {
      ops.renameSync(tmpFile, target);
      break;
    } catch (error) {
      const delay = shouldRetry(error, attempt, options);
      if (delay === null) throw error;
      sleepSync(delay);
    }
  }
  recordReplacedProtectedFile(target, { afterReplace: true });
  if (!options.skipDirectorySync) {
    try { ops.syncDirectorySync(dirname(target)); } catch (error) { warnDirectorySync(dirname(target), error); }
  }
}

// ---------------------------------------------------------------------------------------------
// fsync
// ---------------------------------------------------------------------------------------------

/** fsync a finished file, so a power loss can't leave it empty after a rename. */
export async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return; // Windows can't open a directory for fsync
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch (error) {
    const code = errorCode(error);
    if (!code || !DIR_FSYNC_IGNORED_CODES.has(code)) throw error;
  } finally {
    await handle?.close().catch(() => { /* already closed */ });
  }
}

function syncDirectorySync(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch (error) {
    const code = errorCode(error);
    if (!code || !DIR_FSYNC_IGNORED_CODES.has(code)) throw error;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Write + replace
// ---------------------------------------------------------------------------------------------

export interface AtomicWriteOptions extends AtomicReplaceOptions {
  /**
   * Discard the temp on failure. All callers get a unique temp; by default it is retained for
   * recovery, including after a failed rename.
   */
  uniqueTmp?: boolean;
}

/** A unique temp name beside `target`, for writers that can overlap. */
export function uniqueTmpPath(target: string): string {
  return `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

export async function createAtomicTempFile(target: string, mode = 0o600) {
  for (;;) {
    const path = uniqueTmpPath(target);
    try { return { path, handle: await open(path, 'wx', mode) }; }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
  }
}

function createAtomicTempFileSync(target: string, mode: number, label?: 'unpublished') {
  for (;;) {
    const path = label ? `${target}.${label}-${process.pid}-${randomBytes(6).toString('hex')}.tmp` : uniqueTmpPath(target);
    try { return { path, fd: openSync(path, 'wx', mode) }; }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
  }
}

/**
 * Write `data` to a temp file beside `target`, fsync it, then replace `target` with it (keeping its
 * mode, see {@link replaceFile}). A crash at any point leaves `target` with its previous contents;
 * at worst a stale temp file remains.
 */
export async function atomicWriteFile(
  target: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions & { publish?: (replace: () => Promise<void>) => Promise<void> } = {},
): Promise<void> {
  const end = beginAtomicWrite(target);
  let tmpFile: string | undefined;
  try {
    // An existing target's mode is applied by replaceFile after the write: until then the data is
    // owner-only, so a 0600 file is never briefly readable under a looser umask
    const exists = await lstat(target).then(st => st.isFile(), () => false);
    const { path, handle } = await createAtomicTempFile(target, exists ? 0o600 : (options.mode ?? 0o666));
    tmpFile = path;
    try {
      await handle.writeFile(data, typeof data === 'string' ? 'utf-8' : undefined);
      await handle.sync();
    } finally {
      await handle.close();
    }
    const replace = () => replaceFile(path, target, options);
    await (options.publish ? options.publish(replace) : replace());
  } catch (error) {
    if (options.uniqueTmp && tmpFile) { try { unlinkSync(tmpFile); } catch { /* never created, or renamed */ } }
    throw error;
  } finally {
    end();
  }
}

/** Synchronous {@link atomicWriteFile}. */
export function atomicWriteFileSyncDurable(
  target: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions & {
    /** A first-publication candidate that recovery must never promote. */
    tempLabel?: 'unpublished';
    publish?: (replace: () => void) => void;
  } = {},
): void {
  const end = beginAtomicWrite(target);
  let tmpFile: string | undefined;
  try {
    const exists = (() => { try { return lstatSync(target).isFile(); } catch { return false; } })();
    const { path, fd } = createAtomicTempFileSync(target, exists ? 0o600 : (options.mode ?? 0o666), options.tempLabel);
    tmpFile = path;
    try {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const replace = () => replaceFileSync(path, target, options);
    if (options.publish) options.publish(replace);
    else replace();
  } catch (error) {
    if (options.uniqueTmp && tmpFile) { try { unlinkSync(tmpFile); } catch { /* never created, or renamed */ } }
    throw error;
  } finally {
    end();
  }
}
