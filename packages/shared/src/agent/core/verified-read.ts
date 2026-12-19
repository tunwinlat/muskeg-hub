import { constants, lstatSync, readdirSync, readlinkSync, realpathSync, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isKnownProtectedIdentity, noteProtectedIdentity } from '../../utils/protected-identities.ts';
import { currentProtectedReadPaths } from './current-protected-paths.ts';
import { isProtectedReadPath } from './protected-paths.ts';

export const PROTECTED_READ_DENIED = 'Access denied: cannot read sensitive files';
export const PROTECTED_HARDLINK_DENIED = 'Access denied: this file is a hard link to a protected file';
const CHANGED_FILE = 'Access denied: file path changed before it could be opened';

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function entry(path: string): BigIntStats {
  return lstatSync(path, { bigint: true });
}

/** Most entries listed when looking for protected files, so a huge protected folder cannot stall a read. */
const MAX_PROTECTED_FILES = 4096;

/**
 * The regular files that are protected right now: each protected entry that is a file, and the files
 * directly inside each protected folder (the config dir's own files, the Codex profile's
 * `auth.json`, the WhatsApp auth state). Deeper files are covered by the path rules only.
 */
function protectedFileIdentities(protectedPaths: readonly string[]): BigIntStats[] {
  const found: BigIntStats[] = [];
  const seen = new Set<string>();
  const add = (info: BigIntStats) => {
    const key = `${info.dev}:${info.ino}`;
    if (info.ino === 0n || seen.has(key)) return;
    seen.add(key);
    found.push(info);
  };
  for (const path of protectedPaths) {
    if (found.length >= MAX_PROTECTED_FILES) break;
    try {
      const info = entry(path);
      if (info.isFile()) {
        add(info);
      } else if (info.isDirectory()) {
        for (const name of readdirSync(path)) {
          if (found.length >= MAX_PROTECTED_FILES) break;
          try {
            const child = entry(join(path, name));
            if (child.isFile()) add(child);
          } catch {
            // Gone between the listing and the stat
          }
        }
      }
    } catch {
      // Not there (yet): the path rules still apply
    }
  }
  return found;
}

/**
 * Whether the opened file is a protected file under another name. Compares the opened inode with
 * the protected files as they are now, and with protected files this process saw with more than one
 * link (`utils/protected-identities.ts`): a link survives a rename over its original, so the
 * current files alone would miss it. Every protected file with a second link is added to that set.
 */
function isHardlinkToProtectedFile(opened: BigIntStats, protectedPaths: readonly string[]): boolean {
  if (opened.ino === 0n) return false;
  let hit = isKnownProtectedIdentity(opened);
  for (const info of protectedFileIdentities(protectedPaths)) {
    if (sameIdentity(info, opened)) hit = true;
    noteProtectedIdentity(info);
  }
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
  const protectedPaths = currentProtectedReadPaths();
  const check = (path: string) => {
    if (isProtectedReadPath(path, protectedPaths)) throw new Error(PROTECTED_READ_DENIED);
    options.checkPath?.(path);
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
  await options.authorize?.(path);

  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ELOOP') throw new Error(CHANGED_FILE);
      throw error;
    });
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) throw new Error(PROTECTED_READ_DENIED);
    if (!sameIdentity(before, stats) || before.ctimeNs !== stats.ctimeNs) throw new Error(CHANGED_FILE);
    if (platform === 'linux') {
      // readlink reports the opened dentry, including a rename or deletion since open.
      if (readlinkSync(`/proc/self/fd/${handle.fd}`) !== path) throw new Error(CHANGED_FILE);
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
    // Refresh the secret roots after opening. Configuration and messaging state can appear while
    // a read awaits authorization or I/O. A path lookup here never supplies the bytes.
    const liveProtectedPaths = currentProtectedReadPaths();
    if (isProtectedReadPath(path, liveProtectedPaths) || isProtectedReadPath(requestedPath, liveProtectedPaths)) {
      throw new Error(PROTECTED_READ_DENIED);
    }
    if (isHardlinkToProtectedFile(stats, liveProtectedPaths)) throw new Error(PROTECTED_HARDLINK_DENIED);
    return await consume({ path, handle, stats });
  } finally {
    await handle.close();
  }
}
