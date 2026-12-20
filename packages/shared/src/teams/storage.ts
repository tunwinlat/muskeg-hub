/**
 * Agent Teams — storage
 *
 * CRUD for {workspaceRoot}/teams/{teamSlug}/TEAM.md and profiles/{profileId}.md
 * (layout documented in ./types.ts). Loading never throws for broken files: problems are
 * recorded on `AgentTeam.issues`. Mutations throw `TeamStorageError` for invalid input
 * (bad slug/id, missing team/profile, lead deletion...).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'fs';
import { join, resolve, sep } from 'path';
import { parseFrontmatter } from '../utils/frontmatter.ts';
import { stringify as stringifyYaml } from 'yaml';
import { atomicWriteFileSync } from '../utils/files.ts';
import { THINKING_LEVEL_IDS, isValidThinkingLevel, type ThinkingLevel } from '../agent/thinking-levels.ts';
import { archiveMemberWorkers, parseWorkersConfig, serializeWorkersConfig } from './workers-storage.ts';
import type { AgentTeam, AgentTeamUpdate, TeamMessageInfo, TeamProfile, TeamProfileUpdate } from './types.ts';

export const TEAMS_DIR_NAME = 'teams';
export const TEAM_FILE = 'TEAM.md';
export const PROFILES_DIR_NAME = 'profiles';

/** Slugs/ids: lowercase letters, digits and hyphens only (no path separators, no dots). */
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class TeamStorageError extends Error {
  /** Stable code of the message (`teams.messages.<code>` on the client); absent = English text only. */
  readonly code?: string;
  readonly params?: Record<string, string | number>;

  constructor(message: string, info?: TeamMessageInfo) {
    super(message);
    this.name = 'TeamStorageError';
    if (info) {
      this.code = info.code;
      if (info.params) this.params = info.params;
    }
  }
}

/** The translatable part of an error, if it is a TeamStorageError that carries a code. */
export function teamErrorInfo(error: unknown): TeamMessageInfo | undefined {
  if (!(error instanceof TeamStorageError) || !error.code) return undefined;
  return error.params ? { code: error.code, params: error.params } : { code: error.code };
}

// ============================================================
// Paths & ids
// ============================================================

export function isValidTeamSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && ID_PATTERN.test(slug);
}

export function isValidProfileId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

/** Kebab-case id from a display name ("Security Lead" → "security-lead"). May return ''. */
export function toKebabId(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

export function getTeamsDir(workspaceRoot: string): string {
  return join(workspaceRoot, TEAMS_DIR_NAME);
}

function assertSlug(slug: unknown): asserts slug is string {
  if (!isValidTeamSlug(slug)) {
    throw new TeamStorageError(`Invalid team slug "${String(slug)}" (use lowercase letters, digits and hyphens)`, { code: 'invalidTeamSlug', params: { slug: String(slug) } });
  }
}

function assertProfileId(id: unknown): asserts id is string {
  if (!isValidProfileId(id)) {
    throw new TeamStorageError(`Invalid profile id "${String(id)}" (use lowercase letters, digits and hyphens)`, { code: 'invalidProfileId', params: { id: String(id) } });
  }
}

/** Resolve a path under base and make sure it stays inside it (defense in depth). */
function safeJoin(base: string, ...parts: string[]): string {
  const root = resolve(base);
  const target = resolve(root, ...parts);
  if (target !== root && !target.startsWith(root + sep)) {
    throw new TeamStorageError(`Path escapes teams directory: ${parts.join('/')}`);
  }
  return target;
}

export function getTeamDir(workspaceRoot: string, slug: string): string {
  assertSlug(slug);
  return safeJoin(getTeamsDir(workspaceRoot), slug);
}

export function getProfilePath(workspaceRoot: string, slug: string, profileId: string): string {
  assertProfileId(profileId);
  return safeJoin(getTeamDir(workspaceRoot, slug), PROFILES_DIR_NAME, `${profileId}.md`);
}

// ============================================================
// Parsing helpers
// ============================================================

export interface ParsedFile {
  data: Record<string, unknown>;
  body: string;
  error?: string;
}

export function readMarkdownFile(filePath: string): ParsedFile {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (error) {
    return { data: {}, body: '', error: `cannot read file: ${(error as Error).message}` };
  }
  try {
    // YAML only: a `---js` block is refused here, never evaluated.
    const parsed = parseFrontmatter(raw);
    return { data: parsed.data, body: parsed.content.trim() };
  } catch (error) {
    return { data: {}, body: raw.trim(), error: `invalid frontmatter: ${(error as Error).message}` };
  }
}

export function asString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

export function asStringList(value: unknown): string[] {
  const list = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  return Array.from(new Set(
    list
      .map(entry => asString(entry))
      .filter((entry): entry is string => !!entry),
  ));
}

/** Serialize frontmatter + body. Undefined/empty values are dropped; arrays become YAML lists. */
export function serializeMarkdown(data: Record<string, unknown>, body: string): string {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    if (Array.isArray(value) && value.length === 0) continue;
    clean[key] = value;
  }
  const yaml = stringifyYaml(clean, { lineWidth: 0 }).trimEnd();
  const trimmedBody = body.trim();
  return `---\n${yaml}\n---\n${trimmedBody ? `\n${trimmedBody}\n` : ''}`;
}

// ============================================================
// Load
// ============================================================

/** Load problems: the English text plus, where there is one, its translatable code (same index). */
class IssueCollector {
  readonly messages: string[] = [];
  readonly codes: Array<TeamMessageInfo | null> = [];

  add(message: string, info?: TeamMessageInfo): void {
    this.messages.push(message);
    this.codes.push(info ?? null);
  }
}

function loadProfile(teamDir: string, profileId: string, issues: IssueCollector): TeamProfile {
  const filePath = join(teamDir, PROFILES_DIR_NAME, `${profileId}.md`);
  const parsed = readMarkdownFile(filePath);
  const where = `profiles/${profileId}.md`;
  if (parsed.error) issues.add(`${where}: ${parsed.error}`, { code: 'fileError', params: { file: where, error: parsed.error } });
  const d = parsed.data;

  const name = asString(d.name);
  if (!name && !parsed.error) issues.add(`${where}: missing "name"`, { code: 'missingField', params: { file: where, field: 'name' } });
  const role = asString(d.role);
  if (!role && !parsed.error) issues.add(`${where}: missing "role"`, { code: 'missingField', params: { file: where, field: 'role' } });

  let thinkingLevel: ThinkingLevel | undefined;
  const rawThinking = asString(d.thinkingLevel);
  if (rawThinking) {
    if (isValidThinkingLevel(rawThinking)) thinkingLevel = rawThinking;
    else issues.add(`${where}: invalid thinkingLevel "${rawThinking}" (expected one of ${THINKING_LEVEL_IDS.join(', ')})`, { code: 'invalidThinkingLevelIn', params: { file: where, value: rawThinking, expected: THINKING_LEVEL_IDS.join(', ') } });
  }

  return {
    id: profileId,
    name: name ?? profileId,
    role: role ?? '',
    description: asString(d.description),
    icon: asString(d.icon),
    llmConnection: asString(d.llmConnection),
    model: asString(d.model),
    thinkingLevel,
    sources: asStringList(d.sources),
    skills: asStringList(d.skills),
    instructions: parsed.body,
    path: filePath,
  };
}

/** Load one team. Returns null when the folder doesn't exist (or the slug is invalid). */
export function loadTeam(workspaceRoot: string, slug: string): AgentTeam | null {
  if (!isValidTeamSlug(slug)) return null;
  const teamDir = getTeamDir(workspaceRoot, slug);
  try {
    if (!existsSync(teamDir) || !statSync(teamDir).isDirectory()) return null;
  } catch {
    return null;
  }

  const issues = new IssueCollector();
  const teamFile = join(teamDir, TEAM_FILE);
  let data: Record<string, unknown> = {};
  let charter = '';
  if (!existsSync(teamFile)) {
    issues.add(`${TEAM_FILE} is missing`, { code: 'teamFileMissing', params: { file: TEAM_FILE } });
  } else {
    const parsed = readMarkdownFile(teamFile);
    if (parsed.error) issues.add(`${TEAM_FILE}: ${parsed.error}`, { code: 'fileError', params: { file: TEAM_FILE, error: parsed.error } });
    data = parsed.data;
    charter = parsed.body;
  }

  const name = asString(data.name);
  if (!name && existsSync(teamFile)) issues.add(`${TEAM_FILE}: missing "name"`, { code: 'missingField', params: { file: TEAM_FILE, field: 'name' } });
  const lead = asString(data.lead) ?? '';
  if (!lead && existsSync(teamFile)) issues.add(`${TEAM_FILE}: missing "lead"`, { code: 'missingField', params: { file: TEAM_FILE, field: 'lead' } });

  // Profiles
  const profiles: TeamProfile[] = [];
  const profilesDir = join(teamDir, PROFILES_DIR_NAME);
  let files: string[] = [];
  try {
    files = existsSync(profilesDir) ? readdirSync(profilesDir).filter(f => f.endsWith('.md')).sort() : [];
  } catch (error) {
    issues.add(`${PROFILES_DIR_NAME}/: cannot read directory: ${(error as Error).message}`, { code: 'profilesDirUnreadable', params: { dir: `${PROFILES_DIR_NAME}/`, error: (error as Error).message } });
  }
  for (const file of files) {
    const id = file.slice(0, -3);
    if (!isValidProfileId(id)) {
      issues.add(`profiles/${file}: invalid profile id (file names must be lowercase letters, digits and hyphens)`, { code: 'invalidProfileFileName', params: { file: `profiles/${file}` } });
      continue;
    }
    profiles.push(loadProfile(teamDir, id, issues));
  }

  if (lead) {
    const leadIndex = profiles.findIndex(p => p.id === lead);
    if (leadIndex === -1) {
      issues.add(`Lead profile "${lead}" not found (expected profiles/${lead}.md)`, { code: 'leadNotFound', params: { lead } });
    } else if (leadIndex > 0) {
      profiles.unshift(...profiles.splice(leadIndex, 1));
    }
  }

  const team: AgentTeam = {
    slug,
    name: name ?? slug,
    description: asString(data.description) ?? '',
    icon: asString(data.icon),
    lead,
    charter,
    profiles,
    path: teamDir,
  };
  if (data.workers !== undefined && data.workers !== null) {
    const parsedWorkers = parseWorkersConfig(data.workers);
    team.workers = parsedWorkers.config;
    parsedWorkers.issues.forEach((issue, i) => issues.add(issue, parsedWorkers.issueCodes[i]));
  }
  if (issues.messages.length > 0) {
    team.issues = issues.messages;
    team.issueCodes = issues.codes;
  }
  return team;
}

/** Load all teams of a workspace, sorted by name. Never throws. */
export function loadTeams(workspaceRoot: string): AgentTeam[] {
  const teamsDir = getTeamsDir(workspaceRoot);
  let entries: string[];
  try {
    if (!existsSync(teamsDir)) return [];
    entries = readdirSync(teamsDir);
  } catch {
    return [];
  }
  const teams: AgentTeam[] = [];
  for (const entry of entries) {
    if (!isValidTeamSlug(entry)) continue;
    try {
      const team = loadTeam(workspaceRoot, entry);
      if (team) teams.push(team);
    } catch {
      // loadTeam is defensive already; never let one team break the list.
    }
  }
  return teams.sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
}

// ------------------------------------------------------------
// Cached loading (#39)
// ------------------------------------------------------------

interface TeamsCacheEntry {
  signature: string;
  teams: AgentTeam[];
}

const teamsCache = new Map<string, TeamsCacheEntry>();

function stampOf(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.mtimeNs}:${st.size}:${st.ino}`;
  } catch {
    return '-';
  }
}

/**
 * A fingerprint of every file `loadTeams` reads: the stamps (mtime in ns, size, inode) of teams/,
 * each team folder, its TEAM.md, its profiles/ folder and each profile file. Stats only, nothing is
 * read or parsed. Any edit, add, delete or atomic replace of those files changes it.
 */
function teamsSignature(workspaceRoot: string): string {
  const teamsDir = getTeamsDir(workspaceRoot);
  let entries: string[];
  try {
    entries = readdirSync(teamsDir).filter(isValidTeamSlug).sort();
  } catch {
    return 'none';
  }
  const parts: string[] = [stampOf(teamsDir)];
  for (const entry of entries) {
    const teamDir = join(teamsDir, entry);
    const profilesDir = join(teamDir, PROFILES_DIR_NAME);
    parts.push(entry, stampOf(teamDir), stampOf(join(teamDir, TEAM_FILE)), stampOf(profilesDir));
    try {
      for (const file of readdirSync(profilesDir).filter(f => f.endsWith('.md')).sort()) {
        parts.push(file, stampOf(join(profilesDir, file)));
      }
    } catch {
      // no profiles folder (or unreadable): the folder stamp above already covers it
    }
  }
  return parts.join('|');
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/**
 * `loadTeams` for hot paths (every turn of every session in a workspace with teams): the parsed
 * teams are kept in memory and reused while the signature of the team files is unchanged, so a
 * stale list can't outlive a file change even when no watcher event arrived. The result is
 * read-only (frozen): copy before changing anything. Never throws.
 */
export function loadTeamsCached(workspaceRoot: string): AgentTeam[] {
  const signature = teamsSignature(workspaceRoot);
  const hit = teamsCache.get(workspaceRoot);
  if (hit && hit.signature === signature) return hit.teams;
  const teams = deepFreeze(loadTeams(workspaceRoot));
  teamsCache.set(workspaceRoot, { signature, teams });
  return teams;
}

/** Forget the cached teams of a workspace (all when omitted): the team files changed. */
export function invalidateTeamsCache(workspaceRoot?: string): void {
  if (workspaceRoot === undefined) teamsCache.clear();
  else teamsCache.delete(workspaceRoot);
}

/** Whether the workspace has at least one team folder with a TEAM.md. Cheap: parses nothing. */
export function hasTeams(workspaceRoot: string): boolean {
  const teamsDir = getTeamsDir(workspaceRoot);
  try {
    if (!existsSync(teamsDir)) return false;
    return readdirSync(teamsDir).some(entry => isValidTeamSlug(entry) && existsSync(join(teamsDir, entry, TEAM_FILE)));
  } catch {
    return false;
  }
}

export function teamExists(workspaceRoot: string, slug: string): boolean {
  if (!isValidTeamSlug(slug)) return false;
  return existsSync(getTeamDir(workspaceRoot, slug));
}

// ============================================================
// Team mutations
// ============================================================

/**
 * Field types of an update that came over the wire (#39): text fields are strings and list fields
 * are arrays of strings. Without this, `name: {}` would be written as a YAML map and the team
 * would load with "missing name". Unknown keys are ignored here, as before.
 */
function assertUpdateShape(update: unknown, what: string, textKeys: readonly string[], listKeys: readonly string[]): void {
  if (!update || typeof update !== 'object' || Array.isArray(update)) {
    throw new TeamStorageError(`${what} update must be an object`);
  }
  const record = update as Record<string, unknown>;
  for (const key of textKeys) {
    if (record[key] !== undefined && typeof record[key] !== 'string') {
      throw new TeamStorageError(`${what} "${key}" must be text`);
    }
  }
  for (const key of listKeys) {
    const value = record[key];
    if (value !== undefined && (!Array.isArray(value) || value.some(v => typeof v !== 'string'))) {
      throw new TeamStorageError(`${what} "${key}" must be a list of text values`);
    }
  }
}

const TEAM_KEYS = ['name', 'description', 'icon', 'lead'] as const;

/**
 * Create or update TEAM.md. Creates the team folder (and profiles/) when missing.
 * Unknown frontmatter keys are preserved. Empty strings clear optional fields.
 */
export function saveTeam(workspaceRoot: string, slug: string, update: AgentTeamUpdate): void {
  assertSlug(slug);
  assertUpdateShape(update, 'Team', ['name', 'description', 'icon', 'lead', 'charter'], []);
  if (update.lead) assertProfileId(update.lead);
  const teamDir = getTeamDir(workspaceRoot, slug);
  const teamFile = join(teamDir, TEAM_FILE);

  let data: Record<string, unknown> = {};
  let charter = '';
  if (existsSync(teamFile)) {
    const parsed = readMarkdownFile(teamFile);
    if (!parsed.error) data = parsed.data;
    charter = parsed.body;
  }

  for (const key of TEAM_KEYS) {
    if (update[key] !== undefined) data[key] = update[key];
  }
  if (update.charter !== undefined) charter = update.charter;
  if (update.workers !== undefined) data.workers = serializeWorkersConfig(update.workers);
  if (!asString(data.name)) data.name = slug;

  // Canonical key order first, then any unknown keys.
  const ordered: Record<string, unknown> = {};
  for (const key of TEAM_KEYS) ordered[key] = data[key];
  for (const [key, value] of Object.entries(data)) if (!(key in ordered)) ordered[key] = value;

  mkdirSync(join(teamDir, PROFILES_DIR_NAME), { recursive: true });
  atomicWriteFileSync(teamFile, serializeMarkdown(ordered, charter));
}

/** Delete the whole team folder. */
export function deleteTeam(workspaceRoot: string, slug: string): void {
  assertSlug(slug);
  const teamDir = getTeamDir(workspaceRoot, slug);
  if (!existsSync(teamDir)) throw new TeamStorageError(`Team "${slug}" not found`, { code: 'teamNotFound', params: { slug } });
  rmSync(teamDir, { recursive: true, force: true });
}

// ============================================================
// Profile mutations
// ============================================================

const PROFILE_KEYS = ['name', 'role', 'description', 'icon', 'llmConnection', 'model', 'thinkingLevel', 'sources', 'skills'] as const;

function applyProfileUpdate(data: Record<string, unknown>, update: TeamProfileUpdate): void {
  assertUpdateShape(update, 'Profile', ['name', 'role', 'description', 'icon', 'llmConnection', 'model', 'thinkingLevel', 'instructions'], ['sources', 'skills']);
  for (const key of PROFILE_KEYS) {
    const value = update[key];
    if (value === undefined) continue;
    if (key === 'sources' || key === 'skills') {
      data[key] = asStringList(value);
    } else if (key === 'thinkingLevel') {
      if (value && !isValidThinkingLevel(value)) {
        throw new TeamStorageError(`Invalid thinkingLevel "${String(value)}" (expected one of ${THINKING_LEVEL_IDS.join(', ')})`, { code: 'invalidThinkingLevel', params: { value: String(value), expected: THINKING_LEVEL_IDS.join(', ') } });
      }
      data[key] = value;
    } else {
      data[key] = value;
    }
  }
}

function orderedProfileData(data: Record<string, unknown>): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of PROFILE_KEYS) ordered[key] = data[key];
  for (const [key, value] of Object.entries(data)) if (!(key in ordered)) ordered[key] = value;
  return ordered;
}

export type AddProfileInput = TeamProfileUpdate & { id?: string; name: string; role: string };

/**
 * Create profiles/{id}.md. The id is derived from the name when omitted (made unique with
 * -2, -3...). An explicit id that already exists is an error. If the team has no lead yet,
 * the new profile becomes the lead. Returns the profile id.
 */
export function addProfile(workspaceRoot: string, slug: string, input: AddProfileInput): string {
  assertSlug(slug);
  const teamDir = getTeamDir(workspaceRoot, slug);
  if (!existsSync(teamDir)) throw new TeamStorageError(`Team "${slug}" not found`, { code: 'teamNotFound', params: { slug } });
  const name = asString(input.name);
  const role = asString(input.role);
  if (!name) throw new TeamStorageError('Profile name is required', { code: 'profileNameRequired' });
  if (!role) throw new TeamStorageError('Profile role is required', { code: 'profileRoleRequired' });

  let id: string;
  if (input.id !== undefined && input.id !== '') {
    assertProfileId(input.id);
    id = input.id;
    if (existsSync(getProfilePath(workspaceRoot, slug, id))) {
      throw new TeamStorageError(`Profile "${id}" already exists in team "${slug}"`, { code: 'profileExists', params: { id, slug } });
    }
  } else {
    const base = toKebabId(name) || 'member';
    id = base;
    for (let n = 2; existsSync(getProfilePath(workspaceRoot, slug, id)); n++) {
      id = `${base.slice(0, 60)}-${n}`;
    }
  }

  const data: Record<string, unknown> = {};
  applyProfileUpdate(data, { ...input, name, role });
  mkdirSync(join(teamDir, PROFILES_DIR_NAME), { recursive: true });
  atomicWriteFileSync(getProfilePath(workspaceRoot, slug, id), serializeMarkdown(orderedProfileData(data), input.instructions ?? ''));

  // First profile of a lead-less team becomes the lead.
  const team = loadTeam(workspaceRoot, slug);
  if (team && !team.lead) saveTeam(workspaceRoot, slug, { lead: id });

  return id;
}

/** Update an existing profile. Unknown frontmatter keys are preserved; empty strings clear fields. */
export function saveProfile(workspaceRoot: string, slug: string, profileId: string, update: TeamProfileUpdate): void {
  assertSlug(slug);
  const filePath = getProfilePath(workspaceRoot, slug, profileId);
  if (!existsSync(filePath)) throw new TeamStorageError(`Profile "${profileId}" not found in team "${slug}"`, { code: 'profileNotFound', params: { id: profileId, slug } });
  if (update.name !== undefined && !asString(update.name)) throw new TeamStorageError('Profile name cannot be empty', { code: 'profileNameEmpty' });
  if (update.role !== undefined && !asString(update.role)) throw new TeamStorageError('Profile role cannot be empty', { code: 'profileRoleEmpty' });

  const parsed = readMarkdownFile(filePath);
  const data = parsed.error ? {} : parsed.data;
  applyProfileUpdate(data, update);
  const body = update.instructions !== undefined ? update.instructions : parsed.body;
  atomicWriteFileSync(filePath, serializeMarkdown(orderedProfileData(data), body));
}

/**
 * Delete a profile. The lead can't be deleted (make another profile the lead first).
 * The member's workers are archived first (never deleted): `by: user, note: owner removed`.
 */
export function deleteProfile(workspaceRoot: string, slug: string, profileId: string): void {
  assertSlug(slug);
  const filePath = getProfilePath(workspaceRoot, slug, profileId);
  if (!existsSync(filePath)) throw new TeamStorageError(`Profile "${profileId}" not found in team "${slug}"`, { code: 'profileNotFound', params: { id: profileId, slug } });
  const team = loadTeam(workspaceRoot, slug);
  if (team?.lead === profileId) {
    throw new TeamStorageError(`"${profileId}" is the team lead; make another profile the lead before deleting it`, { code: 'leadCannotBeDeleted', params: { id: profileId } });
  }
  // Archive before unlinking, so a crash in between leaves archived workers of a live member
  // (harmless) rather than active workers of a missing one. Never blocks the delete: worker files are
  // advisory data and an unsafe (symlinked) folder is simply skipped, as it is for every other read.
  try {
    archiveMemberWorkers(workspaceRoot, slug, profileId, 'owner removed');
  } catch {
    // keep going
  }
  unlinkSync(filePath);
}
