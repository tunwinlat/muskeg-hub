/**
 * Identities (device and inode) of protected files that have a second name somewhere.
 *
 * A hardlink to a protected file (`config.json`, `credentials.enc`, ...) is an ordinary-looking path
 * in an allowed folder, so path rules cannot tell it apart. The verified reader (`agent/core/
 * verified-read.ts`) refuses a file whose identity is a protected file's. It checks the protected
 * files as they are at check time, and this set covers the one case that misses: a link made to a
 * protected file whose original was then replaced by rename. The link keeps the old inode, and with
 * it the old secret, while the protected path now names a new inode.
 *
 * Entries come from two places, and only while the inode has another name (`nlink > 1`):
 * - the verified reader, for every protected file it sees that has more than one link, and
 * - `replaceFile` / `replaceFileSync` (`atomic-replace.ts`), for the file a rename is about to
 *   replace, when it is a protected config-dir file.
 * A file with a single link needs no entry. Once renamed over, its inode is gone, nothing can link
 * to it, and the number may be reused by an unrelated file. For the same reason an entry keeps the
 * inode's birth time and only matches a file with the same one, where the file system reports it.
 *
 * Known limit: the set lives in memory. A link made, and the original replaced, before this process
 * ever checked or replaced the protected file (for example across a restart) is not known.
 *
 * Dependency-free on purpose (`atomic-replace.ts` imports it).
 */
import { lstatSync, type BigIntStats } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { resolveConfigDir } from '../config/paths.ts';

/** Oldest entries go first beyond this many; a protected file is replaced a few times a day at most. */
const MAX_ENTRIES = 10_000;

/** Config-dir files a writer replaces by rename and whose old bytes are still secret. */
const REPLACED_PROTECTED_NAMES: ReadonlySet<string> = new Set([
  'config.json', 'config-defaults.json', 'drafts.json', 'preferences.json', 'credentials.enc',
]);

type Identity = Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>;

// "dev:ino" -> birth time (0n when the file system does not report one)
const known = new Map<string, bigint>();

const keyOf = (info: Identity) => `${info.dev}:${info.ino}`;

/** Remember a protected file's identity. Ignored without an inode number or when nothing else links to it. */
export function noteProtectedIdentity(info: BigIntStats): void {
  if (info.ino === 0n || info.nlink <= 1n) return;
  const key = keyOf(info);
  known.delete(key); // refresh the insertion order
  known.set(key, info.birthtimeNs);
  if (known.size > MAX_ENTRIES) known.delete(known.keys().next().value as string);
}

/** Whether `info` is the identity of a protected file this process has seen with another name. */
export function isKnownProtectedIdentity(info: Identity): boolean {
  if (info.ino === 0n) return false;
  const birth = known.get(keyOf(info));
  if (birth === undefined) return false;
  // A recycled inode number has a later birth time. Where it is unavailable (0), trust the number.
  return birth === 0n || info.birthtimeNs === 0n || birth === info.birthtimeNs;
}

function insideConfigDir(path: string): boolean {
  // The active config dir and the default one: both can hold secrets (see current-protected-paths.ts)
  const dirs = [resolveConfigDir(), resolveConfigDir({})].map(dir => resolve(dir));
  const parent = resolve(dirname(path));
  return dirs.some(dir => parent === dir);
}

/**
 * Called by the atomic writers just before a rename replaces `target`: when it is a protected
 * config-dir file with another link, its inode is remembered. Never throws.
 */
export function recordReplacedProtectedFile(target: string): void {
  try {
    if (!REPLACED_PROTECTED_NAMES.has(basename(target)) || !insideConfigDir(target)) return;
    const info = lstatSync(target, { bigint: true });
    if (info.isFile()) noteProtectedIdentity(info);
  } catch {
    // No target yet, or not statable: nothing to remember
  }
}

/** Forget everything (tests). */
export function resetProtectedIdentitiesForTests(): void {
  known.clear();
}

