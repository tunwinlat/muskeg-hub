import { opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandPath } from '../../utils/paths.ts';
import type { CoreBackendConfig } from '../backend/types.ts';
import { createPathCache, resolvePhysical } from './physical-path.ts';
import type { PermissionMode } from '../mode-types.ts';
import { findProtectedRead } from './protected-reads.ts';

const PRIVATE_TOOL_DENIED = 'Private session files are only available to agents in private sessions in the same workspace.';
const NARROW_SEARCH = 'This search may include private session files. Narrow the search to a public folder.';
const CHECK_FAILED = 'Muskeg Hub could not verify Private file access. Use a narrower path or try again.';
const FILE_FIELDS = new Map([
  ['Read', ['file_path', 'path']],
  ['NotebookRead', ['notebook_path']],
  ['Write', ['file_path', 'path']],
  ['Edit', ['file_path', 'path']],
  ['MultiEdit', ['file_path', 'path']],
  ['NotebookEdit', ['notebook_path', 'file_path']],
]);
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'Find', 'LS', 'Ls']);
const LIST_TOOLS = new Set(['LS', 'Ls']);
const SESSION_FILE_TOOLS = new Set([
  'mcp__session__call_llm', 'mcp__session__spawn_session', 'mcp__session__send_agent_message',
  'mcp__session__edit_image', 'mcp__session__generate_video',
]);

const fold = (path: string) => process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
const inside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

interface PrivateToolCall {
  toolName: string;
  input: Record<string, unknown>;
  cwd: string;
  sessionDir: string;
  mode: PermissionMode;
  pi?: boolean;
}

/** Mirror the local path forms accepted by Pi's file tools, including Read's filename fallbacks. */
export function toolPaths(raw: string, pi: boolean, read: boolean): string[] {
  let path = raw;
  if (pi) {
    path = path.replace(/^@/, '').replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');
    if (path.startsWith('file://')) path = fileURLToPath(path);
    if (process.platform === 'win32') {
      const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
      if (drive) path = drive[1] + ':\\' + (drive[2] ?? '').replaceAll('/', '\\');
    }
  }
  if (path === '~' || path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    path = homedir() + path.slice(1);
  }
  // The shared pre-tool pipeline can rewrite an original tilde-prefixed argument.
  const paths = new Set([path]);
  if (raw.startsWith('~')) paths.add(expandPath(raw));
  if (pi && read) {
    // Pi may try decomposed and curly-quote forms if the literal filename is absent.
    const curly = (value: string) => value.replaceAll("'", '\u2019');
    for (const candidate of [...paths]) {
      const nfd = candidate.normalize('NFD');
      paths.add(candidate.replace(/ (AM|PM)\./g, '\u202f$1.'));
      paths.add(nfd);
      paths.add(curly(candidate));
      paths.add(curly(nfd));
    }
  }
  return [...paths];
}

/**
 * Claude and Pi run opaque SDK searches. Refuse a scope that could contain private entries
 * before the SDK sees it. In a disjoint tree, also check symlink entries (even a name-only
 * search can list a link to a private file). Bound the preflight and require a narrower path
 * when we cannot verify it.
 */
async function searchMayIncludePrivate(
  starts: readonly string[],
  check: (path: string) => { physical: string; blocked: boolean; overlaps: boolean },
  recursive: boolean,
): Promise<boolean> {
  const pending = [...starts];
  const seen = new Set<string>();
  let remaining = 100_000;
  while (pending.length) {
    const path = pending.pop()!;
    const target = check(path);
    if (target.blocked || (recursive && target.overlaps)) return true;
    if (seen.has(target.physical)) continue;
    seen.add(target.physical);
    const dir = await opendir(target.physical).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
      throw err;
    });
    if (!dir) continue;
    for await (const entry of dir) {
      if (--remaining < 0) return true;
      const child = join(target.physical, entry.name);
      if (entry.isSymbolicLink()) {
        const linked = check(child);
        if (linked.blocked || (recursive && linked.overlaps)) return true;
        if (recursive) pending.push(child);
      } else if (entry.isDirectory()) {
        if (recursive) pending.push(child);
        else if (check(child).blocked) return true;
      }
    }
  }
  return false;
}

/** Check before any built-in file action, image resize, command approval or model attachment read. */
export async function privateToolDenial(
  getFolders: CoreBackendConfig['getPrivateToolFolders'],
  { toolName, input, cwd, sessionDir, mode, pi = false }: PrivateToolCall,
): Promise<string | undefined> {
  if (!getFolders) return;
  const fields = FILE_FIELDS.get(toolName);
  const search = SEARCH_TOOLS.has(toolName);
  const shell = (toolName === 'Bash' || toolName === 'Monitor') && mode !== 'allow-all';
  const sessionFileTool = SESSION_FILE_TOOLS.has(toolName);
  if (!fields && !search && !shell && !sessionFileTool) return;
  try {
    const folders = await getFolders();
    if (folders.length === 0) return;
    const cache = createPathCache();
    const roots = [...new Set(folders.flatMap(folder => [fold(resolve(folder)), fold(resolvePhysical(folder, { cache }).path)]))];
    if (shell || sessionFileTool) {
      const hit = findProtectedRead(toolName, input, { cwd, sessionDir, protectedPaths: roots });
      // Shells can compute paths. Block known references and overlapping searches here.
      if (hit && (!shell || hit.reason === 'protected' || hit.reason === 'working-directory')) {
        return PRIVATE_TOOL_DENIED;
      }
      return;
    }
    const check = (path: string) => {
      const physical = resolvePhysical(path, { cwd, cache });
      const normalized = resolve(cwd, path);
      const normalizedPhysical = resolvePhysical(normalized, { cache });
      const forms = [fold(normalized), fold(physical.path), fold(normalizedPhysical.path)];
      return {
        physical: physical.path,
        blocked: physical.opaque || normalizedPhysical.opaque || roots.some(root => forms.some(form => inside(form, root))),
        overlaps: roots.some(root => forms.some(form => inside(root, form))),
      };
    };
    if (fields) {
      for (const field of fields) {
        const raw = input[field];
        if (typeof raw !== 'string' || !raw) continue;
        for (const path of toolPaths(raw, pi, toolName === 'Read' || toolName === 'Edit')) {
          if (check(path).blocked) return PRIVATE_TOOL_DENIED;
          // A path may traverse a private directory through an alias, then link back out.
          for (let parent = dirname(path); parent !== '.' && parent !== dirname(parent); parent = dirname(parent)) {
            if (check(parent).blocked) return PRIVATE_TOOL_DENIED;
          }
        }
      }
      return;
    }
    const raw = typeof input.path === 'string' && input.path ? input.path : '.';
    const paths = toolPaths(raw, pi, false);
    if (paths.some(path => check(path).blocked)) return PRIVATE_TOOL_DENIED;
    // Claude Glob accepts path expressions as patterns. Keep them anchored to the checked scope.
    if (toolName === 'Glob' && typeof input.pattern === 'string' &&
        (isAbsolute(input.pattern) || /^(?:~|file:)|(?:^|[\\/,{])\.\.(?:$|[\\/,}])/.test(input.pattern))) {
      return NARROW_SEARCH;
    }
    const starts = paths.flatMap(path => [path, resolve(cwd, path)]);
    if (await searchMayIncludePrivate(starts, check, !LIST_TOOLS.has(toolName))) return NARROW_SEARCH;
    // Classification can change while walking a project. Ask for a retry instead of using a stale list.
    const current = await getFolders();
    if (current.length !== folders.length || current.some((folder, i) => folder !== folders[i])) return CHECK_FAILED;
  } catch {
    return CHECK_FAILED;
  }
}
