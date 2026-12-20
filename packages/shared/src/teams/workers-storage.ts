/**
 * Team workers — storage (docs/design/team-workers.md §4, R9).
 *
 *   teams/{team}/workers/{memberId}/{workerId}.md   (frontmatter + instructions body)
 *   teams/{team}/workers/{memberId}/.stats.json     (server-only writer)
 *
 * Path safety (R9). Worker files are plain files that agents with file rights could replace by a
 * symlink to a secret, and `safeJoin` in storage.ts is only a lexical check. So every read AND write
 * here first walks the path from `teams/{team}/` down with `lstat`: a symlink at any component is
 * refused, every directory component must be a directory, and the final file must be a regular file
 * (not hard-linked elsewhere) whose realpath stays inside the team folder. Reads then open the file
 * with O_NOFOLLOW. Creation uses an exclusive create (`wx`). A refused file is reported as an issue
 * and its content is never read or returned.
 */
import {
  constants as fsConstants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'fs';
import { createHash } from 'crypto';
import { join, sep } from 'path';
import { parseFrontmatter } from '../utils/frontmatter.ts';
import { randomBytes } from 'crypto';
import {
  isPermissionMode,
  parsePermissionMode,
  toCanonicalPermissionMode,
  type PermissionMode,
} from '../agent/mode-types.ts';
import {
  TeamStorageError,
  asString,
  asStringList,
  getTeamDir,
  isValidProfileId,
  isValidTeamSlug,
  serializeMarkdown,
  toKebabId,
} from './storage.ts';
import type {
  TeamWorker,
  TeamMessageInfo,
  TeamWorkersConfig,
  WorkerChange,
  WorkerReturnKind,
  WorkerStats,
} from './types.ts';

export const WORKERS_DIR_NAME = 'workers';
export const WORKER_STATS_FILE = '.stats.json';
export const WORKERS_DEFAULTS: TeamWorkersConfig = {
  enabled: false,
  model: { mode: 'auto' },
  maxPermissionMode: 'guarded',
  maxPerMember: 5,
  maxConcurrentPerMember: 3,
  maxConcurrentPerTeam: 8,
};
export const WORKERS_CEILINGS = { maxPerMember: 20, maxConcurrentPerMember: 8, maxConcurrentPerTeam: 16 } as const;
export const WORKER_LIMITS = { name: 80, scope: 500, instructions: 8000, changeNote: 200, maxChanges: 20 } as const;

/** Issue messages for values that were clamped to a ceiling or default end with this (validation reports them as warnings). */
export const WORKERS_CLAMPED_SUFFIX = ' (clamped)';

/** Largest worker file or sidecar this module will read. */
const MAX_FILE_BYTES = 256 * 1024;

const RETURN_KINDS: readonly WorkerReturnKind[] = ['data', 'diff', 'pass_fail'];
const DEFAULT_WORKER_MODE: PermissionMode = 'ask';
const DEFAULT_RETURNS: WorkerReturnKind = 'data';

// ============================================================
// TEAM.md `workers:` block
// ============================================================

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCap(
  raw: unknown,
  key: keyof typeof WORKERS_CEILINGS,
  issues: string[],
  issueCodes: TeamMessageInfo[],
): number {
  const def = WORKERS_DEFAULTS[key];
  if (raw === undefined || raw === null) return def;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    issues.push(`TEAM.md workers.${key}: must be a whole number of at least 1, using the default ${def}`);
    issueCodes.push({ code: 'workerCapInvalid', params: { field: key, fallback: def } });
    return def;
  }
  const ceiling = WORKERS_CEILINGS[key];
  if (n > ceiling) {
    issues.push(`TEAM.md workers.${key}: ${n} is above the ceiling, using ${ceiling}${WORKERS_CLAMPED_SUFFIX}`);
    issueCodes.push({ code: 'workerCapClamped', params: { field: key, value: n, ceiling } });
    return ceiling;
  }
  return n;
}

/**
 * Parse a raw TEAM.md `workers:` value. Never throws; issues describe clamps / fail-closed.
 * A block that can't be understood (not a mapping, bad `enabled`, bad `model`) loads as the
 * defaults with `enabled: false`.
 */
export function parseWorkersConfig(raw: unknown): { config: TeamWorkersConfig; issues: string[]; issueCodes: TeamMessageInfo[] } {
  const issues: string[] = [];
  const issueCodes: TeamMessageInfo[] = [];
  const off = (reason: string, info: TeamMessageInfo): { config: TeamWorkersConfig; issues: string[]; issueCodes: TeamMessageInfo[] } => ({
    config: { ...WORKERS_DEFAULTS, model: { mode: 'auto' }, enabled: false },
    issues: [...issues, `TEAM.md workers: ${reason}; workers are disabled`],
    issueCodes: [...issueCodes, info],
  });

  if (raw === undefined || raw === null) return { config: { ...WORKERS_DEFAULTS, model: { mode: 'auto' } }, issues, issueCodes };
  if (!isRecord(raw)) return off('the block must be a mapping', { code: 'workerBlockInvalid' });

  let enabled = false;
  if (raw.enabled !== undefined && raw.enabled !== null) {
    if (typeof raw.enabled !== 'boolean') return off(`"enabled" must be true or false, got ${JSON.stringify(raw.enabled)}`, { code: 'workerEnabledInvalid', params: { value: JSON.stringify(raw.enabled) } });
    enabled = raw.enabled;
  }

  let model: TeamWorkersConfig['model'] = { mode: 'auto' };
  const rawModel = raw.model;
  if (rawModel !== undefined && rawModel !== null && !(typeof rawModel === 'string' && rawModel.trim().toLowerCase() === 'auto')) {
    const connection = isRecord(rawModel) ? asString(rawModel.connection) : undefined;
    const modelId = isRecord(rawModel) ? asString(rawModel.model) : undefined;
    if (!connection || !modelId) return off('"model" must be "auto" or { connection, model }', { code: 'workerModelInvalid' });
    model = { mode: 'assigned', connection, model: modelId };
  }

  let maxPermissionMode = WORKERS_DEFAULTS.maxPermissionMode;
  if (raw.maxPermissionMode !== undefined && raw.maxPermissionMode !== null) {
    const parsed = typeof raw.maxPermissionMode === 'string' ? parsePermissionMode(raw.maxPermissionMode) : null;
    if (parsed) maxPermissionMode = parsed;
    else {
      issues.push(`TEAM.md workers.maxPermissionMode: "${String(raw.maxPermissionMode)}" is not a permission mode (explore, ask, guarded, execute), using ${toCanonicalPermissionMode(maxPermissionMode)}${WORKERS_CLAMPED_SUFFIX}`);
      issueCodes.push({ code: 'workerPermissionInvalid', params: { value: String(raw.maxPermissionMode), fallback: toCanonicalPermissionMode(maxPermissionMode) } });
    }
  }

  const config: TeamWorkersConfig = {
    enabled,
    model,
    maxPermissionMode,
    maxPerMember: parseCap(raw.maxPerMember, 'maxPerMember', issues, issueCodes),
    maxConcurrentPerMember: parseCap(raw.maxConcurrentPerMember, 'maxConcurrentPerMember', issues, issueCodes),
    maxConcurrentPerTeam: parseCap(raw.maxConcurrentPerTeam, 'maxConcurrentPerTeam', issues, issueCodes),
  };
  return { config, issues, issueCodes };
}

/** Frontmatter value written by saveTeam (model auto → 'auto'). Values are clamped like parse does. */
export function serializeWorkersConfig(config: TeamWorkersConfig): Record<string, unknown> {
  const cap = (value: number, key: keyof typeof WORKERS_CEILINGS): number => {
    const n = Number.isInteger(value) && value >= 1 ? value : WORKERS_DEFAULTS[key];
    return Math.min(n, WORKERS_CEILINGS[key]);
  };
  return {
    enabled: config.enabled === true,
    model: config.model.mode === 'assigned'
      ? { connection: config.model.connection, model: config.model.model }
      : 'auto',
    maxPermissionMode: toCanonicalPermissionMode(isPermissionMode(config.maxPermissionMode) ? config.maxPermissionMode : WORKERS_DEFAULTS.maxPermissionMode),
    maxPerMember: cap(config.maxPerMember, 'maxPerMember'),
    maxConcurrentPerMember: cap(config.maxConcurrentPerMember, 'maxConcurrentPerMember'),
    maxConcurrentPerTeam: cap(config.maxConcurrentPerTeam, 'maxConcurrentPerTeam'),
  };
}

// ============================================================
// Path safety (R9)
// ============================================================

function refuse(message: string): never {
  throw new TeamStorageError(`Refused: ${message}`);
}

interface ChainResult {
  exists: boolean;
  abs: string;
  stat?: Stats;
}

function assertPart(part: string): void {
  if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\\') || part.includes('\0')) {
    refuse(`invalid path component "${part}"`);
  }
}

/**
 * lstat every component of `rel` below the team folder (and the team folder itself). Symlinks and
 * non-directory parents are refused; a missing component ends the walk (`exists: false`). For an
 * existing leaf the realpath must stay inside the team folder's realpath.
 */
function inspectChain(teamDir: string, rel: string[]): ChainResult {
  for (const part of rel) assertPart(part);
  const abs = join(teamDir, ...rel);

  let teamStat: Stats;
  try {
    teamStat = lstatSync(teamDir);
  } catch {
    return { exists: false, abs };
  }
  if (teamStat.isSymbolicLink() || !teamStat.isDirectory()) refuse('the team folder is a symlink or not a folder');
  const teamReal = realpathSync(teamDir);

  let cur = teamDir;
  let stat: Stats | undefined;
  for (let i = 0; i < rel.length; i++) {
    cur = join(cur, rel[i]!);
    try {
      stat = lstatSync(cur);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { exists: false, abs };
      refuse(`cannot inspect ${rel.slice(0, i + 1).join('/')} (${code ?? 'error'})`);
    }
    if (stat.isSymbolicLink()) refuse(`${rel.slice(0, i + 1).join('/')} is a symlink`);
    if (i < rel.length - 1 && !stat.isDirectory()) refuse(`${rel.slice(0, i + 1).join('/')} is not a folder`);
  }

  const real = realpathSync(cur);
  if (real !== teamReal && !real.startsWith(teamReal + sep)) refuse(`${rel.join('/')} resolves outside the team folder`);
  return { exists: true, abs, stat };
}

function assertRegularFile(rel: string[], stat: Stats | undefined): asserts stat is Stats {
  if (!stat || !stat.isFile()) refuse(`${rel.join('/')} is not a regular file`);
  if (stat.nlink > 1) refuse(`${rel.join('/')} is hard-linked to another file`);
  if (stat.size > MAX_FILE_BYTES) refuse(`${rel.join('/')} is too large`);
}

/** Read a file below the team folder, or null when it doesn't exist. Throws TeamStorageError on any R9 violation. */
function readSafe(teamDir: string, rel: string[]): { raw: string; abs: string } | null {
  const chain = inspectChain(teamDir, rel);
  if (!chain.exists) return null;
  assertRegularFile(rel, chain.stat);
  let fd: number | undefined;
  try {
    fd = openSync(chain.abs, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== chain.stat.ino || opened.dev !== chain.stat.dev) {
      refuse(`${rel.join('/')} changed while it was being opened`);
    }
    return { raw: readFileSync(fd, 'utf-8'), abs: chain.abs };
  } catch (error) {
    if (error instanceof TeamStorageError) throw error;
    return refuse(`cannot read ${rel.join('/')} (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Create the workers/ and workers/{member}/ folders, refusing symlinks, one step at a time. */
function ensureMemberDir(teamDir: string, memberId: string): void {
  if (!existsSync(teamDir)) throw new TeamStorageError('Team folder not found');
  for (const rel of [[WORKERS_DIR_NAME], [WORKERS_DIR_NAME, memberId]]) {
    const chain = inspectChain(teamDir, rel);
    if (chain.exists) {
      if (!chain.stat?.isDirectory()) refuse(`${rel.join('/')} is not a folder`);
      continue;
    }
    mkdirSync(chain.abs);
    const after = inspectChain(teamDir, rel);
    if (!after.exists || !after.stat?.isDirectory()) refuse(`${rel.join('/')} could not be created safely`);
  }
}

/** Tests only: runs between the temp-file write and the final parent-folder check of `writeSafe`. */
export const workersStorageTestHooks: { beforeRename?: () => void } = {};

/**
 * Atomic overwrite of an existing regular file (or creation of a missing one when `allowCreate`).
 *
 * The temp file is written next to the target and renamed over it. A rename follows symlinks in the
 * parent path, so the parent folder is lstat-ed again immediately before it and must be the same
 * folder (dev/ino) the path check saw, and still not a symlink. If it changed, nothing is renamed and
 * the temp file is removed.
 */
function writeSafe(teamDir: string, rel: string[], data: string, allowCreate: boolean): void {
  const chain = inspectChain(teamDir, rel);
  if (chain.exists) assertRegularFile(rel, chain.stat);
  else if (!allowCreate) throw new TeamStorageError(`${rel.join('/')} not found`);

  const parentRel = rel.slice(0, -1);
  const parent = inspectChain(teamDir, parentRel);
  if (!parent.exists || !parent.stat?.isDirectory()) refuse(`${parentRel.join('/')} is not a folder`);
  const parentStat = parent.stat;

  const parentUnchanged = (): void => {
    let now: Stats;
    try {
      now = lstatSync(parent.abs);
    } catch {
      refuse(`${parentRel.join('/')} disappeared while ${rel[rel.length - 1]} was being written`);
    }
    if (now.isSymbolicLink() || !now.isDirectory() || now.dev !== parentStat.dev || now.ino !== parentStat.ino) {
      refuse(`${parentRel.join('/')} changed while ${rel[rel.length - 1]} was being written`);
    }
  };

  const tmp = `${chain.abs}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    parentUnchanged();
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o644 });
    workersStorageTestHooks.beforeRename?.();
    parentUnchanged();
    renameSync(tmp, chain.abs);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* best effort */ }
    throw error;
  }
  inspectChain(teamDir, rel); // a swap during the write is reported, not silently accepted
}

/** Exclusive create: fails when anything (a file, or a symlink, even a dangling one) is already there. */
function createSafe(teamDir: string, rel: string[], data: string): void {
  const chain = inspectChain(teamDir, rel);
  if (chain.exists) throw new TeamStorageError(`${rel[rel.length - 1]} already exists`);
  try {
    writeFileSync(chain.abs, data, { flag: 'wx', mode: 0o644 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new TeamStorageError(`${rel[rel.length - 1]} already exists`);
    throw error;
  }
  try {
    const after = inspectChain(teamDir, rel);
    assertRegularFile(rel, after.stat);
  } catch (error) {
    try { unlinkSync(chain.abs); } catch { /* best effort */ }
    throw error;
  }
}

function assertIds(teamSlug: string, memberId: string, workerId?: string): void {
  if (!isValidTeamSlug(teamSlug)) throw new TeamStorageError(`Invalid team slug "${String(teamSlug)}"`);
  if (!isValidProfileId(memberId)) throw new TeamStorageError(`Invalid member id "${String(memberId)}"`);
  if (workerId !== undefined && !isValidProfileId(workerId)) throw new TeamStorageError(`Invalid worker id "${String(workerId)}"`);
}

// ============================================================
// Worker files
// ============================================================

export function revisionOf(raw: string): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 12);
}

function asIso(value: unknown): string | undefined {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  if (typeof value === 'string' && value.trim()) return value.trim();
  return undefined;
}

function parseChanges(value: unknown): WorkerChange[] {
  if (!Array.isArray(value)) return [];
  const out: WorkerChange[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const at = asIso(entry.at);
    const note = asString(entry.note);
    if (!at || !note) continue;
    const change: WorkerChange = { at, by: entry.by === 'user' ? 'user' : 'owner', note };
    const sessionId = asString(entry.sessionId);
    if (sessionId) change.sessionId = sessionId;
    out.push(change);
  }
  return out.slice(-WORKER_LIMITS.maxChanges);
}

const FOLDED_NOTE = /^(\d+) earlier changes? folded/;

/** Cap a change log at WORKER_LIMITS.maxChanges: the oldest entries fold into one leading line. */
export function capChanges(changes: WorkerChange[]): WorkerChange[] {
  const list = changes.map(c => ({ ...c }));
  while (list.length > WORKER_LIMITS.maxChanges) {
    const a = list.shift()!;
    const b = list.shift()!;
    const count = (c: WorkerChange) => Number(FOLDED_NOTE.exec(c.note)?.[1] ?? 1);
    list.unshift({ at: b.at, by: b.by, note: `${count(a) + count(b)} earlier changes folded` });
  }
  return list;
}

interface WorkerParse {
  worker?: TeamWorker;
  issue?: string;
  issueCode?: TeamMessageInfo;
  data?: Record<string, unknown>;
}

function parseWorkerRaw(raw: string, memberId: string, workerId: string, abs: string): WorkerParse {
  const where = `workers/${memberId}/${workerId}.md`;
  const issue = (text: string, code: string, params: Record<string, string> = {}): WorkerParse => ({
    issue: text,
    issueCode: { code, params: { file: where, ...params } },
  });
  let data: Record<string, unknown>;
  let body: string;
  try {
    // YAML only: a `---js` block is refused (an issue), never evaluated.
    const parsed = parseFrontmatter(raw);
    data = parsed.data;
    body = parsed.content.trim();
  } catch (error) {
    return issue(`${where}: invalid frontmatter: ${(error as Error).message}`, 'workerFileFrontmatter');
  }

  const name = asString(data.name);
  if (!name) return { issue: `${where}: missing "name"`, issueCode: { code: 'missingField', params: { file: where, field: 'name' } }, data };
  if (CONTROL_CHARS.test(name)) return issue(`${where}: "name" contains a line break or control character`, 'workerSingleLine', { field: 'name' });
  const owner = asString(data.owner);
  if (owner !== memberId) return issue(`${where}: "owner" is ${owner ? `"${owner}"` : 'missing'} but the file is in ${memberId}'s folder`, 'workerOwnerMismatch', { member: memberId });
  const scope = asString(data.scope);
  if (!scope) return { issue: `${where}: missing "scope"`, issueCode: { code: 'missingField', params: { file: where, field: 'scope' } }, data };
  if (CONTROL_CHARS.test(scope)) return issue(`${where}: "scope" contains a line break or control character`, 'workerSingleLine', { field: 'scope' });
  if (!body) return issue(`${where}: instructions (body) are empty`, 'missingField', { field: 'instructions' });

  const rawStatus = data.status === undefined ? 'active' : asString(data.status);
  if (rawStatus !== 'active' && rawStatus !== 'archived') {
    return issue(`${where}: invalid status "${String(data.status)}" (expected active or archived)`, 'workerFileEnum',
      { field: 'status', expected: 'active, archived' });
  }

  let permissionMode = DEFAULT_WORKER_MODE;
  if (data.permissionMode !== undefined) {
    const parsed = typeof data.permissionMode === 'string' ? parsePermissionMode(data.permissionMode) : null;
    if (!parsed) return issue(`${where}: invalid permissionMode "${String(data.permissionMode)}" (expected explore, ask, guarded or execute)`, 'workerFileEnum',
      { field: 'permissionMode', expected: 'explore, ask, guarded, execute' });
    permissionMode = parsed;
  }

  let returns = DEFAULT_RETURNS;
  if (data.returns !== undefined) {
    const value = asString(data.returns);
    if (!value || !(RETURN_KINDS as readonly string[]).includes(value)) {
      return issue(`${where}: invalid returns "${String(data.returns)}" (expected ${RETURN_KINDS.join(', ')})`, 'workerFileEnum',
        { field: 'returns', expected: RETURN_KINDS.join(', ') });
    }
    returns = value as WorkerReturnKind;
  }

  const worker: TeamWorker = {
    id: workerId,
    owner: memberId,
    name,
    status: rawStatus,
    scope,
    permissionMode,
    sources: asStringList(data.sources),
    returns,
    createdAt: asIso(data.createdAt) ?? '',
    changes: parseChanges(data.changes),
    instructions: body,
    revision: revisionOf(raw),
    path: abs,
  };
  return { worker, data };
}

/** Read and parse one worker file. `issue` is set for refused or invalid files; their content is never returned. */
function readWorkerFile(teamDir: string, memberId: string, workerId: string): WorkerParse | null {
  const rel = [WORKERS_DIR_NAME, memberId, `${workerId}.md`];
  let read: { raw: string; abs: string } | null;
  try {
    read = readSafe(teamDir, rel);
  } catch (error) {
    return {
      issue: `${rel.join('/')}: ${(error as Error).message}`,
      issueCode: { code: 'workerPathUnreadable', params: { file: rel.join('/') } },
    };
  }
  if (!read) return null;
  return parseWorkerRaw(read.raw, memberId, workerId, read.abs);
}

/** All workers of one member (archived included). Symlinked or invalid files are issues, never read. */
export function listMemberWorkers(workspaceRoot: string, teamSlug: string, memberId: string): WorkerLoadResult {
  const issues: string[] = [];
  const issueCodes: Array<TeamMessageInfo | null> = [];
  const result: WorkerLoadResult = { workers: [], issues, issueCodes };
  const addIssue = (issue: string, info: TeamMessageInfo | null): void => {
    issues.push(issue);
    issueCodes.push(info);
  };
  const folder = `workers/${String(memberId)}`;
  if (!isValidTeamSlug(teamSlug) || !isValidProfileId(memberId)) {
    addIssue(`${folder}: invalid member id`, { code: 'workerIdInvalid', params: { id: folder } });
    return result;
  }
  const teamDir = getTeamDir(workspaceRoot, teamSlug);
  const dirRel = [WORKERS_DIR_NAME, memberId];
  let dir: ChainResult;
  try {
    dir = inspectChain(teamDir, dirRel);
  } catch (error) {
    addIssue(`${folder}: ${(error as Error).message}`, { code: 'workerPathUnreadable', params: { file: folder } });
    return result;
  }
  if (!dir.exists) return result;
  if (!dir.stat?.isDirectory()) {
    addIssue(`${folder}: not a folder`, { code: 'workerPathUnreadable', params: { file: folder } });
    return result;
  }
  let names: string[];
  try {
    names = readdirSync(dir.abs).sort();
  } catch (error) {
    addIssue(`${folder}: cannot read folder: ${(error as Error).message}`, { code: 'workerPathUnreadable', params: { file: folder } });
    return result;
  }
  for (const name of names) {
    if (name === WORKER_STATS_FILE || !name.endsWith('.md')) continue;
    const id = name.slice(0, -3);
    if (!isValidProfileId(id)) {
      const file = `${folder}/${name}`;
      addIssue(`${file}: invalid worker id (file names must be lowercase letters, digits and hyphens)`, { code: 'workerIdInvalid', params: { id: file } });
      continue;
    }
    const parsed = readWorkerFile(teamDir, memberId, id);
    if (!parsed) continue;
    if (parsed.worker) result.workers.push(parsed.worker);
    else if (parsed.issue) addIssue(parsed.issue, parsed.issueCode ?? null);
  }
  return result;
}

export interface WorkerLoadResult {
  workers: TeamWorker[];
  issues: string[];
  issueCodes?: Array<TeamMessageInfo | null>;
}

/** All members' workers keyed by folder name (including folders whose owner no longer exists). */
export function listTeamWorkers(
  workspaceRoot: string,
  teamSlug: string,
): { byMember: Record<string, TeamWorker[]>; issues: string[]; issueCodes?: Array<TeamMessageInfo | null> } {
  const byMember: Record<string, TeamWorker[]> = {};
  const issues: string[] = [];
  const failure = (issue: string, info: TeamMessageInfo) => ({ byMember, issues: [issue], issueCodes: [info] });
  const unreadable = (issue: string) => failure(issue, { code: 'workerPathUnreadable', params: { file: WORKERS_DIR_NAME } });
  if (!isValidTeamSlug(teamSlug)) {
    return failure(`Invalid team slug "${String(teamSlug)}"`, { code: 'invalidTeamSlug', params: { slug: String(teamSlug) } });
  }
  const teamDir = getTeamDir(workspaceRoot, teamSlug);
  let root: ChainResult;
  try {
    root = inspectChain(teamDir, [WORKERS_DIR_NAME]);
  } catch (error) {
    return unreadable(`${WORKERS_DIR_NAME}: ${(error as Error).message}`);
  }
  if (!root.exists) return { byMember, issues };
  if (!root.stat?.isDirectory()) return unreadable(`${WORKERS_DIR_NAME}: not a folder`);
  let entries: string[];
  try {
    entries = readdirSync(root.abs).sort();
  } catch (error) {
    return unreadable(`${WORKERS_DIR_NAME}: cannot read folder: ${(error as Error).message}`);
  }
  const issueCodes: Array<TeamMessageInfo | null> = [];
  for (const entry of entries) {
    if (!isValidProfileId(entry)) {
      const folder = `${WORKERS_DIR_NAME}/${entry}`;
      issues.push(`${folder}: invalid member folder name`);
      issueCodes.push({ code: 'workerIdInvalid', params: { id: folder } });
      continue;
    }
    const member = listMemberWorkers(workspaceRoot, teamSlug, entry);
    byMember[entry] = member.workers;
    issues.push(...member.issues);
    issueCodes.push(...member.issues.map((_, i) => member.issueCodes?.[i] ?? null));
  }
  return { byMember, issues, issueCodes };
}

/** One worker, or null when missing, refused (symlink etc.) or invalid. */
export function loadWorker(workspaceRoot: string, teamSlug: string, memberId: string, workerId: string): TeamWorker | null {
  if (!isValidTeamSlug(teamSlug) || !isValidProfileId(memberId) || !isValidProfileId(workerId)) return null;
  const parsed = readWorkerFile(getTeamDir(workspaceRoot, teamSlug), memberId, workerId);
  return parsed?.worker ?? null;
}

export interface CreateWorkerInput {
  name: string;
  scope: string;
  instructions: string;
  permissionMode?: PermissionMode;
  sources?: string[];
  returns?: WorkerReturnKind;
  change: Omit<WorkerChange, 'at'>;
}

/** Control characters (C0, DEL, C1) and Unicode line/paragraph separators: no line breaks or terminal escapes. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function checkText(label: string, value: string | undefined, max: number, singleLine = false): string {
  const text = (value ?? '').trim();
  if (!text) throw new TeamStorageError(`Worker ${label} is required`);
  if (text.length > max) throw new TeamStorageError(`Worker ${label} is too long (${text.length} of at most ${max} characters)`);
  if (singleLine && CONTROL_CHARS.test(text)) {
    throw new TeamStorageError(`Worker ${label} must be a single line: no line breaks or control characters`);
  }
  return text;
}

function checkChange(change: Omit<WorkerChange, 'at'>): WorkerChange {
  // A log line is data for people to read: control characters and line breaks become spaces.
  const note = change.note.replace(new RegExp(CONTROL_CHARS.source, 'g'), ' ').trim().slice(0, WORKER_LIMITS.changeNote);
  if (!note) throw new TeamStorageError('A change note is required');
  const entry: WorkerChange = { at: new Date().toISOString(), by: change.by === 'user' ? 'user' : 'owner', note };
  if (change.sessionId) entry.sessionId = change.sessionId;
  return entry;
}

const WORKER_KEYS = ['name', 'owner', 'status', 'scope', 'permissionMode', 'sources', 'returns', 'createdAt', 'changes'] as const;

function serializeWorker(data: Record<string, unknown>, instructions: string): string {
  const ordered: Record<string, unknown> = {};
  for (const key of WORKER_KEYS) ordered[key] = data[key];
  for (const [key, value] of Object.entries(data)) if (!(key in ordered)) ordered[key] = value;
  return serializeMarkdown(ordered, instructions);
}

function changeToYaml(c: WorkerChange): Record<string, unknown> {
  return { at: c.at, by: c.by, note: c.note, ...(c.sessionId ? { sessionId: c.sessionId } : {}) };
}

function modeOrThrow(mode: unknown): PermissionMode {
  const parsed = typeof mode === 'string' ? parsePermissionMode(mode) : null;
  if (!parsed) throw new TeamStorageError(`Invalid permissionMode "${String(mode)}" (expected explore, ask, guarded or execute)`);
  return parsed;
}

function returnsOrThrow(value: unknown): WorkerReturnKind {
  if (typeof value !== 'string' || !(RETURN_KINDS as readonly string[]).includes(value)) {
    throw new TeamStorageError(`Invalid returns "${String(value)}" (expected ${RETURN_KINDS.join(', ')})`);
  }
  return value as WorkerReturnKind;
}

/** Exclusive create; id derived from name (toKebabId). Throws TeamStorageError if it exists or input is invalid. */
export function createWorker(workspaceRoot: string, teamSlug: string, memberId: string, input: CreateWorkerInput): TeamWorker {
  assertIds(teamSlug, memberId);
  const name = checkText('name', input.name, WORKER_LIMITS.name, true);
  const scope = checkText('scope', input.scope, WORKER_LIMITS.scope, true);
  const instructions = checkText('instructions', input.instructions, WORKER_LIMITS.instructions);
  const id = toKebabId(name);
  if (!id) throw new TeamStorageError('Worker name must contain letters or digits');
  const permissionMode = input.permissionMode === undefined ? DEFAULT_WORKER_MODE : modeOrThrow(input.permissionMode);
  const returns = input.returns === undefined ? DEFAULT_RETURNS : returnsOrThrow(input.returns);
  const change = checkChange(input.change);

  const teamDir = getTeamDir(workspaceRoot, teamSlug);
  ensureMemberDir(teamDir, memberId);
  const data: Record<string, unknown> = {
    name,
    owner: memberId,
    status: 'active',
    scope,
    permissionMode: toCanonicalPermissionMode(permissionMode),
    sources: asStringList(input.sources ?? []),
    returns,
    createdAt: change.at,
    changes: [changeToYaml(change)],
  };
  createSafe(teamDir, [WORKERS_DIR_NAME, memberId, `${id}.md`], serializeWorker(data, instructions));
  const created = loadWorker(workspaceRoot, teamSlug, memberId, id);
  if (!created) throw new TeamStorageError(`Worker "${id}" was written but could not be read back`);
  return created;
}

export type WorkerPatch = Partial<
  Pick<TeamWorker, 'name' | 'scope' | 'instructions' | 'permissionMode' | 'sources' | 'returns' | 'status'>
>;

function applyPatch(current: TeamWorker, data: Record<string, unknown>, patch: WorkerPatch, change: WorkerChange): { data: Record<string, unknown>; instructions: string } {
  const next = { ...data };
  let instructions = current.instructions;
  if (patch.name !== undefined) next.name = checkText('name', patch.name, WORKER_LIMITS.name, true);
  if (patch.scope !== undefined) next.scope = checkText('scope', patch.scope, WORKER_LIMITS.scope, true);
  if (patch.instructions !== undefined) instructions = checkText('instructions', patch.instructions, WORKER_LIMITS.instructions);
  if (patch.permissionMode !== undefined) next.permissionMode = toCanonicalPermissionMode(modeOrThrow(patch.permissionMode));
  if (patch.sources !== undefined) next.sources = asStringList(patch.sources);
  if (patch.returns !== undefined) next.returns = returnsOrThrow(patch.returns);
  if (patch.status !== undefined) {
    if (patch.status !== 'active' && patch.status !== 'archived') throw new TeamStorageError(`Invalid status "${String(patch.status)}"`);
    next.status = patch.status;
  }
  // The id, owner and createdAt are never patched. Re-state the owner from the folder.
  next.owner = current.owner;
  const log = capChanges([...current.changes, change]);
  next.changes = log.map(changeToYaml);
  return { data: next, instructions };
}

/** Refuses (TeamStorageError) when `revision` doesn't match the file on disk. Appends `change` (log capped). */
export function updateWorker(
  workspaceRoot: string,
  teamSlug: string,
  memberId: string,
  workerId: string,
  revision: string,
  patch: WorkerPatch,
  change: Omit<WorkerChange, 'at'>,
): TeamWorker {
  assertIds(teamSlug, memberId, workerId);
  const teamDir = getTeamDir(workspaceRoot, teamSlug);
  const rel = [WORKERS_DIR_NAME, memberId, `${workerId}.md`];
  const read = readSafe(teamDir, rel);
  if (!read) throw new TeamStorageError(`Worker "${workerId}" not found`);
  if (revisionOf(read.raw) !== revision) {
    throw new TeamStorageError(`Worker "${workerId}" changed on disk since revision ${revision}; call list_workers again and retry`, { code: 'workerChanged', params: { id: workerId } });
  }
  const parsed = parseWorkerRaw(read.raw, memberId, workerId, read.abs);
  if (!parsed.worker || !parsed.data) throw new TeamStorageError(parsed.issue ?? `Worker "${workerId}" is invalid`);

  const entry = checkChange(change);
  const { data, instructions } = applyPatch(parsed.worker, parsed.data, patch, entry);
  const text = serializeWorker(data, instructions);

  // Narrow the read-modify-write window: re-check the file is still the revision we read.
  const again = readSafe(teamDir, rel);
  if (!again || revisionOf(again.raw) !== revision) {
    throw new TeamStorageError(`Worker "${workerId}" changed on disk during the update; call list_workers again and retry`, { code: 'workerChanged', params: { id: workerId } });
  }
  writeSafe(teamDir, rel, text, false);
  const updated = loadWorker(workspaceRoot, teamSlug, memberId, workerId);
  if (!updated) throw new TeamStorageError(`Worker "${workerId}" was written but could not be read back`);
  return updated;
}

/**
 * Permanent delete (user only). Removes the file (or, for a refused symlinked worker file, the link
 * itself: never its target). Parent folders must still be real folders.
 */
export function deleteWorker(workspaceRoot: string, teamSlug: string, memberId: string, workerId: string): void {
  assertIds(teamSlug, memberId, workerId);
  const teamDir = getTeamDir(workspaceRoot, teamSlug);
  const rel = [WORKERS_DIR_NAME, memberId, `${workerId}.md`];
  const parent = inspectChain(teamDir, rel.slice(0, -1));
  if (!parent.exists) throw new TeamStorageError(`Worker "${workerId}" not found`);
  const abs = join(parent.abs, rel[rel.length - 1]!);
  let st: Stats;
  try {
    st = lstatSync(abs);
  } catch {
    throw new TeamStorageError(`Worker "${workerId}" not found`);
  }
  if (!st.isSymbolicLink() && !st.isFile()) refuse(`${rel.join('/')} is not a regular file`);
  unlinkSync(abs);
}

/** Archive every active worker of a member (member removal). Returns archived ids. */
export function archiveMemberWorkers(workspaceRoot: string, teamSlug: string, memberId: string, note: string): string[] {
  assertIds(teamSlug, memberId);
  const archived: string[] = [];
  for (const worker of listMemberWorkers(workspaceRoot, teamSlug, memberId).workers) {
    if (worker.status !== 'active') continue;
    try {
      updateWorker(workspaceRoot, teamSlug, memberId, worker.id, worker.revision, { status: 'archived' }, { by: 'user', note });
      archived.push(worker.id);
    } catch {
      // A file changed or became unsafe in between: leave it; the next validation reports it.
    }
  }
  return archived;
}

// ============================================================
// Stats sidecar
// ============================================================

export function emptyWorkerStats(): WorkerStats {
  return {
    useCount: 0,
    outcomes: { pass: 0, fail: 0, partial: 0, unstructured: 0 },
    verdicts: { accepted: 0, reworked: 0, discarded: 0 },
    costUsd: 0,
    costUnknownTasks: 0,
  };
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function normalizeStats(value: unknown): WorkerStats {
  const v = isRecord(value) ? value : {};
  const outcomes = isRecord(v.outcomes) ? v.outcomes : {};
  const verdicts = isRecord(v.verdicts) ? v.verdicts : {};
  const stats: WorkerStats = {
    useCount: Math.floor(num(v.useCount)),
    outcomes: {
      pass: Math.floor(num(outcomes.pass)),
      fail: Math.floor(num(outcomes.fail)),
      partial: Math.floor(num(outcomes.partial)),
      unstructured: Math.floor(num(outcomes.unstructured)),
    },
    verdicts: {
      accepted: Math.floor(num(verdicts.accepted)),
      reworked: Math.floor(num(verdicts.reworked)),
      discarded: Math.floor(num(verdicts.discarded)),
    },
    costUsd: num(v.costUsd),
    costUnknownTasks: Math.floor(num(v.costUnknownTasks)),
  };
  const lastUsedAt = num(v.lastUsedAt);
  if (lastUsedAt > 0) stats.lastUsedAt = lastUsedAt;
  if (isRecord(v.lastModel)) {
    const connection = asString(v.lastModel.connection);
    const model = asString(v.lastModel.model);
    if (connection && model) stats.lastModel = { connection, model };
  }
  return stats;
}

/** Missing sidecar → empty, not corrupt. Corrupt, unreadable or symlinked → empty and `corrupt: true`. */
export function readWorkerStats(
  workspaceRoot: string,
  teamSlug: string,
  memberId: string,
): { stats: Record<string, WorkerStats>; corrupt: boolean } {
  if (!isValidTeamSlug(teamSlug) || !isValidProfileId(memberId)) return { stats: {}, corrupt: true };
  const teamDir = getTeamDir(workspaceRoot, teamSlug);
  let read: { raw: string } | null;
  try {
    read = readSafe(teamDir, [WORKERS_DIR_NAME, memberId, WORKER_STATS_FILE]);
  } catch {
    return { stats: {}, corrupt: true };
  }
  if (!read) return { stats: {}, corrupt: false };
  try {
    const parsed = JSON.parse(read.raw) as unknown;
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.workers)) return { stats: {}, corrupt: true };
    const stats: Record<string, WorkerStats> = {};
    for (const [id, value] of Object.entries(parsed.workers)) {
      if (isValidProfileId(id)) stats[id] = normalizeStats(value);
    }
    return { stats, corrupt: false };
  } catch {
    return { stats: {}, corrupt: true };
  }
}

/**
 * Read-modify-write of one worker's stats. The whole step is synchronous, so calls in one process
 * never interleave (that is the per-team serialisation); another process could still lose an
 * increment, which is acceptable for advisory data. A corrupt sidecar is replaced starting from
 * zeros. Never throws: returns false (nothing written) for an unsafe path (symlink etc.), invalid
 * ids or an I/O error, so a task start never fails because of statistics.
 */
export function updateWorkerStats(
  workspaceRoot: string,
  teamSlug: string,
  memberId: string,
  workerId: string,
  fn: (s: WorkerStats) => WorkerStats,
): boolean {
  try {
    assertIds(teamSlug, memberId, workerId);
    const teamDir = getTeamDir(workspaceRoot, teamSlug);
    const rel = [WORKERS_DIR_NAME, memberId, WORKER_STATS_FILE];
    // A sidecar that exists but is unsafe must stop the write; corrupt content is just replaced.
    const before = inspectChain(teamDir, rel);
    if (before.exists) assertRegularFile(rel, before.stat);
    const { stats } = readWorkerStats(workspaceRoot, teamSlug, memberId);
    const next = normalizeStats(fn(stats[workerId] ?? emptyWorkerStats()));
    stats[workerId] = next;
    ensureMemberDir(teamDir, memberId);
    writeSafe(teamDir, rel, `${JSON.stringify({ version: 1, workers: stats }, null, 2)}\n`, true);
    return true;
  } catch {
    return false;
  }
}
