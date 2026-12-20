/**
 * The protected read paths of this Craft server right now (`protected-paths.ts`): its config dir
 * secrets, the Native Codex profile and the systemd credentials directory. For checks on what an
 * agent asks Craft to read (tool calls, call_llm attachments); Craft's own reads never use this.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveConfigDir } from '../../config/paths.ts';
import { expandPath } from '../../utils/paths.ts';
import { nativeCodexProfileDir } from '../backend/codex/setup.ts';
import { getProtectedReadPaths, isProtectedReadPath, resolveThroughExistingAncestor } from './protected-paths.ts';

/**
 * Registered workspace roots, read straight from the config file. Not `getWorkspaces()`: this runs
 * on every protected-path check and must not load workspace configs or create folders.
 */
export function registeredWorkspaceRoots(configDir: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf-8')) as { workspaces?: Array<{ rootPath?: unknown }> };
    return (Array.isArray(parsed.workspaces) ? parsed.workspaces : [])
      .map(w => (typeof w?.rootPath === 'string' ? expandPath(w.rootPath) : ''))
      .filter(Boolean);
  } catch {
    return [];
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

/** Recomputed per call (one directory listing), so new entries and env changes apply at once. */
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
