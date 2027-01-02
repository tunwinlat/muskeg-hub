/**
 * Paths that commands an agent runs must never read: Craft's secrets and the Native Codex profile.
 *
 * One source for both consumers: the deny-read entries of the Codex permission profiles
 * (native-codex-agent.ts) and Craft's own read-only auto-allow check. Craft's server process reads
 * all of these itself; only commands run for an agent are restricted.
 *
 * The config dir is default-deny at its top level: every entry is protected except the few that
 * agents legitimately read (CONFIG_DIR_READABLE_ENTRIES), so a new secret file there is covered
 * without a code change. Well-known secret names are listed even before they exist. Each path is
 * returned in its literal and its real (symlink-resolved) form.
 */
import { lstatSync, opendirSync, readdirSync } from 'node:fs';
import pathModule, { isAbsolute, join, resolve, win32 } from 'node:path';
import { BROWSER_UPLOAD_STAGING_DIRECTORY, CONFIG_DIR, DELEGATION_RECOVERY_DIRECTORY, DELEGATION_RECOVERY_FENCE, PRIVATE_CODEX_ADMISSION_DIRECTORY } from '../../config/paths.ts';
import { PROTECTED_IDENTITY_DIRECTORY } from '../../utils/protected-identities.ts';
import { createPathCache, resolvePhysical, resolvePhysicalPath, type PathCache } from './physical-path.ts';

/** Top-level config-dir entries agents may read: workspaces (sessions, skills, sources), docs, UI config. */
export const CONFIG_DIR_READABLE_ENTRIES: readonly string[] = Object.freeze([
  'workspaces', 'docs', 'permissions', 'themes', 'tool-icons',
]);

/** Secret (or private) config-dir entries, protected even when they don't exist yet. */
export const CONFIG_DIR_KNOWN_PROTECTED_ENTRIES: readonly string[] = Object.freeze([
  PROTECTED_IDENTITY_DIRECTORY, BROWSER_UPLOAD_STAGING_DIRECTORY, DELEGATION_RECOVERY_DIRECTORY, DELEGATION_RECOVERY_FENCE, PRIVATE_CODEX_ADMISSION_DIRECTORY, 'codex', 'credentials.enc', 'sdk-recovery-ownership', 'sdk-recovery-receipts',
  // Migration backups of the old credentials format (they still hold the old secrets). Other
  // siblings (`credentials.enc.legacy-craft-vN.<hash>.bak`, `credentials.enc.corrupt-*`,
  // `credentials.enc.*.tmp`) are covered by the default-deny listing of the config dir.
  'credentials.enc.legacy-craft-v1.bak', 'credentials.enc.legacy-craft-v2.bak',
  'config.json', 'config-defaults.json', 'drafts.json', 'preferences.json', 'logs', 'run', 'project-links', '.server.lock',
]);

export interface ProtectedReadPathsInput {
  /** Craft's config dir (CRAFT_CONFIG_DIR). */
  configDir: string;
  /**
   * Further config dirs protected by the same rules, e.g. the default `~/.craft-agent` while
   * `CRAFT_CONFIG_DIR` points elsewhere: it can still hold another instance's tokens.
   */
  extraConfigDirs?: readonly string[];
  /** The Native Codex profile (CODEX_HOME), when Codex is set up; may live outside the config dir. */
  codexHome?: string;
  /** systemd `$CREDENTIALS_DIRECTORY` of the server, when set. */
  credentialsDir?: string;
  /**
   * Registered workspace roots. Only those outside the config dir matter: the messaging gateway's
   * legacy storage (`<root>/messaging`) can still hold the WhatsApp linked-device keys there.
   */
  workspaceRoots?: readonly string[];
}

/**
 * WhatsApp linked-device (Baileys) auth state, relative to a workspace's messaging dir. It sits
 * under the otherwise readable `workspaces/` entry, so it is listed on its own. The worker reads
 * it with plain fs calls, which these checks never touch.
 */
export const MESSAGING_PROTECTED_SUBPATH: readonly string[] = Object.freeze(['messaging', 'whatsapp-auth']);

/**
 * `path` as the kernel resolves it: segment by segment on disk, so `..` goes to the real parent
 * of a symlink and a dangling symlink is followed (`physical-path.ts`). The part that does not
 * exist is appended as written.
 */
export function resolveThroughExistingAncestor(path: string): string {
  return resolvePhysicalPath(path);
}

// Pin the production destination before a sandboxed command can change any profile alias.
// CONFIG_DIR is itself fixed at startup. Tests with an explicit profile use the same resolver.
const activeBrowserUploadConfig = resolveThroughExistingAncestor(resolve(CONFIG_DIR));
export function browserUploadConfigDirectory(configDir: string): string {
  return configDir === CONFIG_DIR ? activeBrowserUploadConfig : resolveThroughExistingAncestor(resolve(configDir));
}

/**
 * Absolute paths whose contents agent commands must not read (files or whole directories), in
 * literal and real form, sorted and de-duplicated. Reads the config dir's top-level listing (call
 * it again to pick up new entries).
 */
export function getProtectedReadPaths(
  input: ProtectedReadPathsInput,
  identityScan?: { takeEntry?: () => boolean },
): string[] {
  // Path authorization needs the full list, including resolved targets of config symlinks.
  // Identity collection separately visits known paths and streams ordinary entries under its budget.
  function* namesAt(path: string): Iterable<string> {
    try {
      if (!identityScan) {
        yield* readdirSync(path);
      } else if (identityScan.takeEntry) {
        const dir = opendirSync(path);
        try {
          for (let item = dir.readSync(); item && identityScan.takeEntry(); item = dir.readSync()) yield item.name;
        } finally {
          dir.closeSync();
        }
      }
    } catch {
      // Missing or unreadable.
    }
  }
  const out = new Set<string>();
  const cache = createPathCache();
  const physicalForm = (path: string) => resolvePhysicalPath(path, { cache });
  const add = (path: string | undefined) => {
    if (!path || !isAbsolute(path)) return;
    const literal = resolve(path);
    out.add(literal);
    out.add(physicalForm(literal));
  };

  // An entry of an extra config dir can contain the active config dir (`CRAFT_CONFIG_DIR` set to
  // `<default>/profiles/work`: `profiles` holds it). Protecting that entry whole would lock the
  // instance out of its own sessions, plans and sandbox folders. Such an entry is replaced by its
  // children, minus the one on the way to the active dir (which has its own rules), so sibling
  // instances stay protected and every ancestor of the active dir stays unprotected.
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';
  const activeForms =
    input.configDir && isAbsolute(input.configDir)
      ? [resolve(input.configDir), physicalForm(resolve(input.configDir))]
      : [];
  const formsOf = (path: string) => [resolve(path), physicalForm(resolve(path))];
  const holdsActive = (path: string) =>
    formsOf(path).some(form => activeForms.some(active => isWithin(active, form, caseInsensitive)));
  const isActive = (path: string) =>
    formsOf(path).some(form => activeForms.some(active => isWithin(form, active, caseInsensitive) && isWithin(active, form, caseInsensitive)));
  const addUnlessHoldingActive = (path: string) => {
    if (!holdsActive(path)) return add(path);
    if (isActive(path)) return; // the active dir itself: its own rules apply
    try {
      if (identityScan && !lstatSync(path).isDirectory()) return;
      for (const name of namesAt(path)) addUnlessHoldingActive(join(path, name));
    } catch {
      // Unreadable: nothing to add below it.
    }
  };

  const configDirs = [input.configDir, ...(input.extraConfigDirs ?? [])];
  for (const [index, configDir] of configDirs.entries()) {
    if (!configDir || !isAbsolute(configDir)) continue;
    const addEntry = index === 0 ? add : addUnlessHoldingActive;
    const readable = new Set(CONFIG_DIR_READABLE_ENTRIES);
    if (!identityScan?.takeEntry) {
      for (const name of CONFIG_DIR_KNOWN_PROTECTED_ENTRIES) addEntry(join(configDir, name));
    }
    if (index === 0) add(join(browserUploadConfigDirectory(configDir), BROWSER_UPLOAD_STAGING_DIRECTORY));
    for (const name of namesAt(configDir)) {
      if (readable.has(name)) continue;
      const path = join(configDir, name);
      if (!CONFIG_DIR_KNOWN_PROTECTED_ENTRIES.includes(name) || (identityScan?.takeEntry && index !== 0 && holdsActive(path))) {
        addEntry(path);
      }
    }
    // WhatsApp auth state: one per workspace dir under the config dir (enumerated like the top
    // level, so a workspace created later is covered at the next call).
    try {
      for (const id of namesAt(join(configDir, 'workspaces'))) {
        add(join(configDir, 'workspaces', id, ...MESSAGING_PROTECTED_SUBPATH));
      }
    } catch {
      // No workspaces dir yet.
    }
  }
  // The legacy `<root>/messaging` of workspaces registered outside the config dir.
  for (const root of input.workspaceRoots ?? []) {
    if (root && isAbsolute(root)) add(join(root, ...MESSAGING_PROTECTED_SUBPATH));
  }
  add(input.codexHome);
  add(input.credentialsDir);
  return [...out].sort();
}

/**
 * Files whose siblings named `<name>.*`, `<name>~*`, `<name>-*` and `<name>_*` are protected too, even when they do not exist: dated
 * backups (`config.json.bak-<date>`) and migration copies (`credentials.enc.legacy-*`, `.corrupt-*`,
 * `.tmp`). The listing above covers the ones on disk; this covers one created between a check and
 * the read that follows it. Applied to every protected entry with one of these names.
 */
export const PROTECTED_NAME_PREFIX_STEMS: readonly string[] = Object.freeze(['config.json', 'credentials.enc']);

/** Backup suffix separators. Keep hyphen last so it is literal in Codex's glob character class. */
export const PROTECTED_NAME_PREFIX_SEPARATORS = '.~_-';

/** Whether `path` is, or lies under, `<dir of a stem>/<stem><separator><anything>` for a protected stem entry. */
function isWithinProtectedNamePrefix(path: string, protectedPaths: readonly string[], caseInsensitive: boolean, paths: typeof win32): boolean {
  const { basename, dirname, relative, sep, isAbsolute } = paths;
  const fold = (v: string) => (caseInsensitive ? v.toLowerCase() : v);
  for (const entry of protectedPaths) {
    const stem = PROTECTED_NAME_PREFIX_STEMS.find(name => fold(basename(entry)) === fold(name));
    if (!stem) continue;
    const rel = relative(fold(dirname(entry)), fold(path));
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    const first = rel.split(sep)[0]!;
    const next = first.charAt(stem.length);
    if (first.startsWith(fold(stem)) && next && PROTECTED_NAME_PREFIX_SEPARATORS.includes(next)) return true;
  }
  return false;
}

function isWithin(path: string, root: string, caseInsensitive: boolean, paths: typeof win32 = pathModule): boolean {
  const { relative, sep, isAbsolute } = paths;
  const a = caseInsensitive ? path.toLowerCase() : path;
  const b = caseInsensitive ? root.toLowerCase() : root;
  if (a === b) return true;
  const rel = relative(b, a);
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Device namespaces and UNC shares can name local files without their drive path. Reject them,
 * alternate data streams, DOS devices and Win32's trimming aliases before any normalization.
 */
export function isAmbiguousWindowsReadPath(path: string): boolean {
  const spelling = path.replaceAll('/', '\\');
  const components = spelling.replace(/^[a-z]:/i, '').split('\\');
  return spelling.startsWith('\\\\') || components.some(part =>
    part.includes(':') ||
    (part !== '.' && part !== '..' && /[. ]$/.test(part)) ||
    /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
  );
}

/** A short name must resolve before it can be compared with the protected long names. */
export function hasWindowsShortName(path: string): boolean {
  return /(?:^|[\\/])[^\\/]*~\d+(?:\.[^\\/]*)?(?:[\\/]|$)/i.test(path);
}

/**
 * Whether reading `path` would reach a protected path (or something inside one). Compare the
 * literal spelling and the on-disk resolution. Case-insensitive on macOS and Windows.
 */
export function isProtectedReadPath(
  path: string,
  protectedPaths: readonly string[],
  options: { cwd?: string; platform?: NodeJS.Platform; cache?: PathCache; resolvePhysical?: typeof resolvePhysical } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const caseInsensitive = platform === 'darwin' || platform === 'win32';
  const cwd = options.cwd ?? process.cwd();
  const windows = platform === 'win32';
  const pathOps = windows ? win32 : pathModule;
  if (windows && isAmbiguousWindowsReadPath(path)) return true;

  const literal = pathOps.resolve(cwd, path);
  const physical = (options.resolvePhysical ?? resolvePhysical)(path, { cwd, cache: options.cache });
  // A per-process path describes the server, not the agent's shell. Reject unresolved aliases too.
  if (physical.opaque || (windows && (isAmbiguousWindowsReadPath(physical.path) || hasWindowsShortName(physical.path)))) return true;

  return [literal, physical.path].some(candidate =>
    hasWhatsAppAuthComponents(candidate, pathOps.sep, caseInsensitive)
    || protectedPaths.some(root => isWithin(candidate, root, caseInsensitive, pathOps))
    || isWithinProtectedNamePrefix(candidate, protectedPaths, caseInsensitive, pathOps),
  );
}

/**
 * Reserve the auth directory at any workspace root. Its location must stay protected even
 * when the workspace listing is unreadable or the root is no longer registered. This also
 * covers an external root left by an older installation, with no discovery or migration.
 */
function hasWhatsAppAuthComponents(path: string, separator: string, caseInsensitive: boolean): boolean {
  const components = (caseInsensitive ? path.toLowerCase() : path).split(separator);
  return components.some((component, index) =>
    component === MESSAGING_PROTECTED_SUBPATH[0] && components[index + 1] === MESSAGING_PROTECTED_SUBPATH[1],
  );
}
