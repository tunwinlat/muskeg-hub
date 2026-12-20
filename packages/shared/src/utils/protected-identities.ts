import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveConfigDir } from '../config/paths.ts';

/** Oldest entries go first beyond this many; a protected file is replaced a few times a day at most. */
const MAX_ENTRIES = 10_000;

/** Config-dir files a writer replaces by rename and whose old bytes are still secret. */
const REPLACED_PROTECTED_NAMES: ReadonlySet<string> = new Set([
  'config.json', 'config-defaults.json', 'drafts.json', 'preferences.json', 'credentials.enc',
]);

type Identity = Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>;

// Some runtimes substitute mutable ctime for unavailable birth time. Equality can also occur
// for real birth times, so this conservative fallback may deny a recycled inode erroneously.
const stableBirth = (info: Identity): bigint =>
  info.birthtimeNs === info.ctimeNs ? 0n : info.birthtimeNs;

export const PROTECTED_IDENTITY_DIRECTORY = '.protected-identities';

// The bounded in-memory fallback covers readers and writers outside an initialized server.
const known = new Map<string, Set<bigint>>();
const persisted = new Set<string>();
let ledger: string | undefined;
let warnedLedger = false;

const keyOf = (info: Identity) => `${info.dev}_${info.ino}`;

function warnLedger(): void {
  if (warnedLedger) return;
  warnedLedger = true;
  console.warn('Protected file identity history is unavailable or incomplete.');
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function privateDirectory(info: BigIntStats): boolean {
  return info.isDirectory() && (process.platform === 'win32'
    || ((info.mode & 0o077n) === 0n && info.uid === BigInt(process.getuid!())));
}

function ensureDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/**
 * Pin the directory for marker operations on Linux. Elsewhere rely on the private config
 * directory boundary and check the canonical spelling and the directory's metadata.
 */
function inDirectory<T>(path: string, create: boolean, use: (dir: string) => T): T {
  let before: BigIntStats;
  try {
    before = lstatSync(path, { bigint: true });
  } catch (error) {
    if (!create || !missing(error)) throw error;
    ensureDirectory(path);
    before = lstatSync(path, { bigint: true });
  }
  if (!privateDirectory(before)) throw new Error('Expected private identity directory');
  if (process.platform !== 'linux') {
    if (realpathSync.native(path) !== path) throw new Error('Identity directory moved');
    return use(path);
  }
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!privateDirectory(opened) || opened.dev !== before.dev || opened.ino !== before.ino) {
      throw new Error('Identity directory moved');
    }
    return use(`/proc/self/fd/${fd}`);
  } finally {
    closeSync(fd);
  }
}

/** Explicit server startup only, after its config directory exists. No history is loaded into RAM. */
export function enableProtectedIdentityHistory(): void {
  const path = join(realpathSync.native(resolveConfigDir()), PROTECTED_IDENTITY_DIRECTORY);
  inDirectory(path, true, () => {});
  if (ledger !== path) persisted.clear();
  ledger = path;
}

function validMarker(path: string): boolean {
  try {
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.size !== 0n || info.nlink !== 1n ||
      (process.platform !== 'win32' && ((info.mode & 0o077n) !== 0n || info.uid !== BigInt(process.getuid!())))) {
      throw new Error('Invalid identity marker');
    }
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

/** One directory per device/inode, one zero-byte marker per observed birth value. */
function persist(path: string, info: Identity, birth: bigint): void {
  inDirectory(path, false, root => inDirectory(join(root, keyOf(info)), true, dir => {
    const marker = join(dir, String(birth));
    if (validMarker(marker)) return;
    try {
      closeSync(openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !validMarker(marker)) throw error;
    }
  }));
}

/** Remember singly linked files only when durable server history is enabled. */
export function noteProtectedIdentity(info: BigIntStats): void {
  if (info.ino === 0n || (!ledger && info.nlink <= 1n)) return;
  const birth = stableBirth(info);
  if (ledger) {
    const markerKey = `${keyOf(info)}:${birth}`;
    if (persisted.has(markerKey)) return;
    try {
      persist(ledger, info, birth);
      persisted.add(markerKey);
      if (persisted.size > MAX_ENTRIES) persisted.delete(persisted.values().next().value!);
      return;
    } catch {
      warnLedger();
    }
  }
  const key = keyOf(info);
  const birthdays = known.get(key) ?? new Set<bigint>();
  if (birthdays.size < 16) birthdays.add(birth);
  else birthdays.add(0n);
  known.delete(key);
  known.set(key, birthdays);
  if (known.size > MAX_ENTRIES) known.delete(known.keys().next().value as string);
}

export function isKnownProtectedIdentity(info: Identity): boolean {
  if (info.ino === 0n) return false;
  const key = keyOf(info);
  const birth = stableBirth(info);
  const remembered = known.get(key);
  if (remembered && (birth === 0n || remembered.has(0n) || remembered.has(birth))) return true;
  if (!ledger) return false;
  try {
    return inDirectory(ledger, false, root => {
      try {
        return inDirectory(join(root, key), false, dir =>
          birth === 0n || validMarker(join(dir, '0')) || validMarker(join(dir, String(birth))));
      } catch (error) {
        if (missing(error)) return false;
        throw error;
      }
    });
  } catch {
    warnLedger();
    return false;
  }
}

function insideConfigDir(path: string): boolean {
  // The active config dir and the default one: both can hold secrets (see current-protected-paths.ts)
  const dirs = [resolveConfigDir(), resolveConfigDir({})].map(dir => resolve(dir));
  const parent = resolve(dirname(path));
  return dirs.some(dir => parent === dir);
}

/**
 * Called around atomic replacements of protected config entries. Standalone writers keep the
 * in-memory history of old linked files. Server writers also prime the new generation.
 */
export function recordReplacedProtectedFile(
  target: string,
  options?: { afterReplace?: true; actualPath?: string },
): void {
  if (options?.afterReplace && !ledger) return;
  try {
    if (!REPLACED_PROTECTED_NAMES.has(basename(target)) || !insideConfigDir(target)) return;
    const info = lstatSync(options?.actualPath ?? target, { bigint: true });
    if (info.isFile()) noteProtectedIdentity(info);
  } catch {
    // No target yet, or not statable: nothing to remember
  }
}

/** Forget everything (tests). */
export function resetProtectedIdentitiesForTests(): void {
  known.clear();
  persisted.clear();
  ledger = undefined;
  warnedLedger = false;
}

