/**
 * Resolve a path the way the kernel does, one segment at a time on disk.
 *
 * `path.resolve()` removes `..` as text: `/proc/self/cwd/../../config.json` becomes `/config.json`,
 * and `<link>/../x` drops the link instead of going to the link target's parent. Permission checks
 * that compare paths need what the kernel will open instead:
 * - each existing segment is replaced by its real path, so a `..` after it goes to the real parent;
 * - a symlink whose target does not exist (yet) is followed through `readlink`, so a dangling
 *   `<project>/link -> ~/.ssh/authorized_keys` resolves outside the project;
 * - the part that does not exist is appended as written.
 *
 * Some paths name another process's view of the file system: `/proc/self/cwd`, `/proc/<pid>/root`,
 * `/dev/fd/3`, `/dev/stdin`. Resolved here they describe the server process, not the agent's
 * shell, so they are reported as `opaque`: callers treat them as unknown (fail closed).
 */
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, sep } from 'node:path';

/** Per-call memo of file-system lookups (`null`: the lookup failed). */
export interface PathCache {
  /** Resolved walks by raw absolute path. */
  walked: Map<string, WalkState>;
  /** `lstat` kind of an entry: missing, a symlink, or anything else. */
  kind: Map<string, 'missing' | 'link' | 'other'>;
  real: Map<string, string | null>;
  link: Map<string, string | null>;
}

export function createPathCache(): PathCache {
  return { walked: new Map(), kind: new Map(), real: new Map(), link: new Map() };
}

function entryKind(cache: PathCache | undefined, path: string): 'missing' | 'link' | 'other' {
  const known = cache?.kind.get(path);
  if (known) return known;
  let kind: 'missing' | 'link' | 'other';
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    kind = !stat ? 'missing' : stat.isSymbolicLink() ? 'link' : 'other';
  } catch {
    kind = 'missing';
  }
  cache?.kind.set(path, kind);
  return kind;
}

export interface PhysicalPath {
  path: string;
  /** Reaches a per-process view (`/proc/self/...`, `/proc/<pid>/...`, `/dev/fd/...`): unknowable. */
  opaque: boolean;
}

const MAX_LINK_HOPS = 40;
/** Paths up to this long resolve their parent through the memo (recursion depth stays small). */
const MAX_MEMO_PATH = 4096;
/** A per-process entry, or something inside one (`/proc/self` itself resolves to `/proc/<pid>`). */
const PER_PROCESS = /^\/proc\/(?:self|thread-self|\d+)(?:\/|$)|^\/dev\/(?:fd|stdin|stdout|stderr)(?:\/|$)/;

function lookup(cache: PathCache | undefined, kind: 'real' | 'link', path: string): string | null {
  const memo = cache?.[kind];
  if (memo?.has(path)) return memo.get(path)!;
  let value: string | null;
  try {
    value = kind === 'real' ? realpathSync.native(path) : readlinkSync(path);
  } catch {
    value = null;
  }
  memo?.set(path, value);
  return value;
}

function segments(path: string): string[] {
  return path.split(process.platform === 'win32' ? /[\\/]+/ : /\/+/);
}

/** Where a walk stands: the real path so far, and whether it went opaque or past a missing entry. */
export interface WalkState {
  current: string;
  opaque: boolean;
  missing: boolean;
}

function walk(state: WalkState, pending: string[], cache: PathCache | undefined): WalkState {
  let { current, opaque, missing } = state;
  let hops = 0;
  while (pending.length) {
    const segment = pending.shift()!;
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, segment);
    if (missing) {
      // Past a missing entry nothing below exists: the rest is plain text.
      current = next;
      continue;
    }
    if (PER_PROCESS.test(next)) opaque = true;
    // `current` is already real, so an entry in it that is not a symlink is real as is.
    const kind = entryKind(cache, next);
    if (kind === 'other') {
      // Win32 realpath expands DOS short components even when they aren't symlinks.
      current = process.platform === 'win32' ? lookup(cache, 'real', next) ?? next : next;
      continue;
    }
    if (kind === 'missing') {
      current = next; // does not exist: the rest is taken as written
      missing = true;
      continue;
    }
    const real = lookup(cache, 'real', next);
    if (real !== null) {
      current = real;
      if (PER_PROCESS.test(current)) opaque = true;
      continue;
    }
    const target = hops < MAX_LINK_HOPS ? lookup(cache, 'link', next) : null;
    if (target !== null) {
      // A dangling symlink: continue from its target.
      hops++;
      const targetRoot = isAbsolute(target) ? parse(target).root || sep : '';
      if (targetRoot) current = targetRoot;
      pending.unshift(...segments(target.slice(targetRoot.length)));
      continue;
    }
    current = next; // a link that cannot be followed: taken as written
    missing = true;
  }
  return { current, opaque, missing };
}

/** Walk state for an absolute, unnormalized path; memoized per raw parent text within a cache. */
function walkAbsolute(absolute: string, cache: PathCache | undefined): WalkState {
  const known = cache?.walked.get(absolute);
  if (known) return known;
  const root = parse(absolute).root || sep;
  let state: WalkState;
  const cut = process.platform === 'win32' ? Math.max(absolute.lastIndexOf('/'), absolute.lastIndexOf('\\')) : absolute.lastIndexOf('/');
  // (Long paths are walked in one go: no deep recursion.)
  if (cache && cut >= root.length && absolute.length <= MAX_MEMO_PATH) {
    // Most checks share their folders (`<cwd>/a`, `<cwd>/b`): resolve the parent once.
    state = walk(walkAbsolute(absolute.slice(0, cut) || root, cache), [absolute.slice(cut + 1)], cache);
  } else {
    state = walk({ current: root, opaque: false, missing: false }, segments(absolute.slice(root.length)), cache);
  }
  cache?.walked.set(absolute, state);
  return state;
}

/**
 * `path` (relative to `cwd`, default the process cwd) as the kernel would resolve it. Never throws.
 */
export function resolvePhysical(path: string, options: { cwd?: string; cache?: PathCache } = {}): PhysicalPath {
  const absolute = isAbsolute(path) ? path : `${options.cwd ?? process.cwd()}${sep}${path}`;
  const state = walkAbsolute(absolute, options.cache);
  return { path: state.current, opaque: state.opaque };
}

/** Just the path of `resolvePhysical`. */
export function resolvePhysicalPath(path: string, options: { cwd?: string; cache?: PathCache } = {}): string {
  return resolvePhysical(path, options).path;
}
