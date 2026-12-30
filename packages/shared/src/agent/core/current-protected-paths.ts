/**
 * The protected read paths of this Craft server right now (`protected-paths.ts`): its config dir
 * secrets, the Native Codex profile and the systemd credentials directory. For checks on what an
 * agent asks Craft to read (tool calls, call_llm attachments); Craft's own reads never use this.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveConfigDir } from '../../config/paths.ts';
import { expandPath } from '../../utils/paths.ts';
import { nativeCodexProfileDir } from '../backend/codex/setup.ts';
import { getProtectedReadPaths, isProtectedReadPath, resolveThroughExistingAncestor } from './protected-paths.ts';

// Cache workspace paths without keeping raw config bytes, which can contain secrets.
const MAX_CACHED_CONFIGS = 4;
const registeredRootsCache = new Map<string, { digest: string; roots: string[] }>();

/**
 * Read registration metadata without initializing workspaces. Hash the bytes from
 * the opened file so even a same-size update with identical timestamps invalidates
 * the cached parse. Filesystem paths and protected entries are discovered separately.
 */
export function registeredWorkspaceRoots(configDir: string): string[] {
  let fd: number | undefined;
  try {
    fd = openSync(join(configDir, 'config.json'), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return [];
    const contents = readFileSync(fd);
    const digest = createHash('sha256').update(contents).digest('hex');
    const cached = registeredRootsCache.get(configDir);
    if (cached?.digest === digest) return cached.roots.map(root => expandPath(root));

    const parsed = JSON.parse(contents.toString('utf-8')) as { workspaces?: Array<{ rootPath?: unknown }> } | null;
    const roots = (Array.isArray(parsed?.workspaces) ? parsed.workspaces : [])
      .flatMap(w => typeof w?.rootPath === 'string' && w.rootPath ? [w.rootPath] : []);
    registeredRootsCache.delete(configDir);
    if (registeredRootsCache.size >= MAX_CACHED_CONFIGS) {
      const oldest = registeredRootsCache.keys().next().value;
      if (oldest !== undefined) registeredRootsCache.delete(oldest);
    }
    registeredRootsCache.set(configDir, { digest, roots });
    return roots.map(root => expandPath(root));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Config dirs besides the active one that the same rules cover: the default `<home>/.craft-agent`
 * when `CRAFT_CONFIG_DIR` points elsewhere. It can hold another instance's tokens, and the file
 * viewer and the agent must not reach them just because this instance runs from another dir.
 * `home` is a parameter so tests can point it at a seeded folder.
 */
export function additionalProtectedConfigDirs(configDir: string, home: string = homedir()): string[] {
  const defaultDir = resolveConfigDir({}, home);
  const same = resolve(defaultDir) === resolve(configDir)
    || resolveThroughExistingAncestor(resolve(defaultDir)) === resolveThroughExistingAncestor(resolve(configDir));
  // An active dir inside the default one (`<default>/profiles/work`) still gets the default dir's
  // secrets protected; getProtectedReadPaths leaves out the entries that hold the active dir.
  return same ? [] : [defaultDir];
}

/** Discover protected entries and aliases live, independently of cached registration metadata. */
export function currentProtectedReadPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  codexHome?: string,
  identityScan?: Parameters<typeof getProtectedReadPaths>[1],
): string[] {
  const configDir = resolveConfigDir(env, home);
  const extraConfigDirs = additionalProtectedConfigDirs(configDir, home);
  return getProtectedReadPaths({
    configDir,
    extraConfigDirs,
    codexHome: codexHome ?? nativeCodexProfileDir(configDir, env),
    credentialsDir: env.CREDENTIALS_DIRECTORY,
    workspaceRoots: [configDir, ...extraConfigDirs].flatMap(registeredWorkspaceRoots),
  }, identityScan);
}

/** Whether an agent-requested read of `path` would reach one of them (symlinks and `..` resolved on disk). */
export function isAgentReadOfProtectedPath(path: string, cwd?: string): boolean {
  return isProtectedReadPath(path, currentProtectedReadPaths(), cwd ? { cwd } : {});
}
