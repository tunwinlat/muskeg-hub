import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readFileSync, readlinkSync, realpathSync, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { enableProtectedIdentityHistory, isKnownProtectedIdentity, noteProtectedIdentity, PROTECTED_IDENTITY_DIRECTORY } from '../../utils/protected-identities.ts';
import { CRAFT_SERVER_SECRET_ENV_KEYS } from '../../config/server-secrets.ts';
import { currentProtectedReadPaths } from './current-protected-paths.ts';
import { isProtectedReadPath } from './protected-paths.ts';

export const PROTECTED_READ_DENIED = 'Access denied: cannot read sensitive files';
export const PROTECTED_HARDLINK_DENIED = 'Access denied: this file is a hard link to a protected file';
export const CHANGED_FILE = 'Access denied: file path changed before it could be opened';

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function entry(path: string): BigIntStats {
  return lstatSync(path, { bigint: true });
}

/** Most entries listed when looking for protected files, so a huge protected folder cannot stall a read. */
const MAX_PROTECTED_FILES = 4096;
let warnedScanLimit = false;

/**
 * Scan protected roots without following directory symlinks. Check all explicitly protected files
 * before spending the walk budget, so a large tree cannot hide a known config entry.
 */
function visitProtectedIdentities(visit: (info: BigIntStats) => void): void {
  const seen = new Set<string>();
  const directories = new Set<string>();
  let remaining = MAX_PROTECTED_FILES;
  const takeEntry = () => {
    if (remaining > 0) {
      remaining--;
      return true;
    }
    if (!warnedScanLimit) {
      warnedScanLimit = true;
      console.warn('Protected file identity scan reached its entry limit; some files were not checked.');
    }
    return false;
  };
  const inspect = (path: string, enqueue = true, statPath = path) => {
    if (basename(path) === PROTECTED_IDENTITY_DIRECTORY) return;
    try {
      const info = entry(statPath);
      if (info.isDirectory() && enqueue) directories.add(path);
      if (!info.isFile() || info.ino === 0n) return;
      const key = `${info.dev}:${info.ino}`;
      if (seen.has(key)) return;
      seen.add(key);
      visit(info);
    } catch {
      // The entry is absent or unreadable.
    }
  };

  for (const path of currentProtectedReadPaths(undefined, undefined, undefined, {})) inspect(path);
  for (const dir of directories) {
    for (const name of ['auth.json', 'config.json', 'config-defaults.json', 'credentials.enc',
      'token', 'token.json', ...CRAFT_SERVER_SECRET_ENV_KEYS]) {
      inspect(join(dir, name), false);
    }
  }
  for (const path of currentProtectedReadPaths(undefined, undefined, undefined, { takeEntry })) inspect(path);
  for (const path of directories) {
    let fd: number | undefined;
    try {
      if (!entry(path).isDirectory() || realpathSync.native(path) !== path) continue;
      let dirPath = path;
      if (process.platform === 'linux') {
        fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        dirPath = `/proc/self/fd/${fd}`;
        if (readlinkSync(dirPath) !== path) continue;
      }
      const dir = opendirSync(dirPath);
      try {
        for (let child = dir.readSync(); child; child = dir.readSync()) {
          if (!takeEntry()) return;
          inspect(join(path, child.name), true, join(dirPath, child.name));
        }
      } finally {
        dir.closeSync();
      }
    } catch {
      // Directory disappeared or is unreadable.
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
}

/** A bind mount can expose another name for a secret outside the mount.
 * Refuse native turns when the protected inventory already has aliased files. */
export function hasAliasedProtectedFiles(): boolean {
  let aliased = false;
  visitProtectedIdentities(info => { if (info.nlink > 1n) aliased = true; });
  return aliased;
}

/** Prime history before accepting untrusted reads, including files with only one name. */
export function initializeProtectedIdentityHistory(): void {
  enableProtectedIdentityHistory();
  visitProtectedIdentities(noteProtectedIdentity);
}

/** Compare the opened inode with current protected files and retained generations. */
function isHardlinkToProtectedFile(opened: BigIntStats): boolean {
  if (opened.ino === 0n) return false;
  let hit = isKnownProtectedIdentity(opened);
  visitProtectedIdentities(info => {
    if (sameIdentity(info, opened)) hit = true;
    noteProtectedIdentity(info);
  });
  return hit;
}

// Platforms without /proc/self/fd expose only the opened file's identity to Node. Verify the
// canonical directory chain too: replacing an entry changes its parent directory's metadata.
function parentEntries(path: string): Array<{ path: string; info: BigIntStats }> {
  const parents: Array<{ path: string; info: BigIntStats }> = [];
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = entry(parent);
    if (!info.isDirectory()) throw new Error(CHANGED_FILE);
    parents.push({ path: parent, info });
    if (dirname(parent) === parent) return parents;
  }
}

function parentsUnchanged(parents: Array<{ path: string; info: BigIntStats }>): boolean {
  return parents.every(parent => {
    const after = entry(parent.path);
    return after.isDirectory() && sameIdentity(parent.info, after) && parent.info.ctimeNs === after.ctimeNs
      && parent.info.mtimeNs === after.mtimeNs;
  });
}

function prepareRead(requestedPath: string, platform: NodeJS.Platform, checkPath?: (path: string) => void) {
  const protectedPaths = currentProtectedReadPaths();
  const check = (path: string) => {
    if (isProtectedReadPath(path, protectedPaths)) throw new Error(PROTECTED_READ_DENIED);
    checkPath?.(path);
  };
  // Refuse device namespaces and protected spellings before opening anything.
  if (isProtectedReadPath(requestedPath, protectedPaths)) throw new Error(PROTECTED_READ_DENIED);
  const path = realpathSync.native(requestedPath);
  check(path);
  const before = entry(path);
  if (!before.isFile()) throw new Error('Access denied: expected a regular file');
  // A file with several links is fine (package managers hardlink node_modules). A link to a
  // protected file is not: it is refused below, on the opened file's identity.
  const parents = platform === 'linux' ? [] : parentEntries(path);
  return { path, before, parents };
}

function verifyOpenedPath(
  fd: number, stats: BigIntStats, path: string, before: BigIntStats,
  parents: ReturnType<typeof parentEntries>, platform: NodeJS.Platform,
): void {
  if (!stats.isFile()) throw new Error(PROTECTED_READ_DENIED);
  if (!sameIdentity(before, stats) || before.ctimeNs !== stats.ctimeNs) throw new Error(CHANGED_FILE);
  if (platform === 'linux') {
    // readlink reports the opened dentry, including a rename or deletion since open.
    if (readlinkSync(`/proc/self/fd/${fd}`) !== path) throw new Error(CHANGED_FILE);
  } else {
    if (realpathSync.native(path) !== path) throw new Error(CHANGED_FILE);
    if (!parentsUnchanged(parents)) {
      // An unrelated file created or removed in a folder on the way changes that folder's
      // timestamps too, so a changed timestamp alone proves nothing. Look again once, against a
      // fresh snapshot: the path must still resolve to itself and its leaf must still be the
      // opened file, which a replaced folder or file cannot satisfy.
      const retry = parentEntries(path);
      if (realpathSync.native(path) !== path || !sameIdentity(stats, entry(path)) || !parentsUnchanged(retry)) {
        throw new Error(CHANGED_FILE);
      }
    }
  }
}

function assertUnprotectedIdentity(requestedPath: string, path: string, stats: BigIntStats): void {
  // Refresh the secret roots after opening. Configuration and messaging state can appear while
  // a read awaits authorization or I/O. A path lookup here never supplies the bytes.
  const liveProtectedPaths = currentProtectedReadPaths();
  if (isProtectedReadPath(path, liveProtectedPaths) || isProtectedReadPath(requestedPath, liveProtectedPaths)) {
    throw new Error(PROTECTED_READ_DENIED);
  }
  if (isHardlinkToProtectedFile(stats)) throw new Error(PROTECTED_HARDLINK_DENIED);
}

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function withVerifiedReadFileSync<T>(requestedPath: string, consume: (fd: number) => T): T {
  const platform = process.platform;
  const { path, before, parents } = prepareRead(requestedPath, platform);
  const fd = openSync(path, readFlags);
  try {
    const stats = fstatSync(fd, { bigint: true });
    try {
      verifyOpenedPath(fd, stats, path, before, parents, platform);
    } catch {
      // SDK preflight may defer ordinary filesystem errors, but an opened file must be verifiable.
      throw new Error(CHANGED_FILE);
    }
    assertUnprotectedIdentity(requestedPath, path, stats);
    return consume(fd);
  } finally {
    closeSync(fd);
  }
}

/** Read config Edit input while the synchronous permission pipeline owns the descriptor. */
export function readVerifiedTextSync(requestedPath: string): string {
  return withVerifiedReadFileSync(requestedPath, fd => readFileSync(fd, 'utf-8'));
}

/** Classify the opened identity for SDK tools which reopen the path after the hook returns. */
export function isVerifiedProtectedRead(requestedPath: string): boolean {
  try {
    return withVerifiedReadFileSync(requestedPath, () => false);
  } catch (error) {
    if (error instanceof Error && (error.message === PROTECTED_READ_DENIED || error.message === PROTECTED_HARDLINK_DENIED)) return true;
    throw error;
  }
}

export interface VerifiedReadFile {
  path: string;
  handle: FileHandle;
  stats: BigIntStats;
}

/**
 * Authorize the requested and canonical paths, then read exclusively from the opened file.
 * The callback borrows the handle until it returns. Stable symlinks to allowed files work
 * because we open the checked canonical target. A swapped leaf or ancestor fails closed.
 */
export async function withVerifiedReadFile<T>(
  requestedPath: string,
  consume: (file: VerifiedReadFile) => T | Promise<T>,
  options: {
    checkPath?: (path: string) => void;
    authorize?: (path: string) => Promise<void>;
    /** Which verification to run (tests): `/proc/self/fd` on Linux, directory metadata elsewhere. */
    platform?: NodeJS.Platform;
  } = {},
): Promise<T> {
  const platform = options.platform ?? process.platform;
  const { path, before, parents } = prepareRead(requestedPath, platform, options.checkPath);
  await options.authorize?.(path);

  const handle = await open(path, readFlags)
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ELOOP') throw new Error(CHANGED_FILE);
      throw error;
    });
  try {
    const stats = await handle.stat({ bigint: true });
    verifyOpenedPath(handle.fd, stats, path, before, parents, platform);
    assertUnprotectedIdentity(requestedPath, path, stats);
    return await consume({ path, handle, stats });
  } finally {
    await handle.close();
  }
}
