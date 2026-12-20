/**
 * Shared PreToolUse utilities and centralized PreToolUse pipeline.
 *
 * Individual utility functions (path expansion, skill qualification, etc.)
 * are used by the centralized `runPreToolUseChecks()` pipeline, which both
 * agent backends (Claude and Pi) call with normalized input and then translate
 * the result to their SDK-specific format. Pi hosts non-Anthropic model
 * providers (OpenAI, GitHub Copilot, Bedrock, etc.) under a single backend,
 * so they inherit this pipeline transparently.
 *
 * Pipeline steps:
 * 1. Permission mode check: Block tools disallowed by current mode
 * 2. Source blocking: Block tools from inactive MCP sources
 * 3. Prerequisite check: Block source tools until guide.md is read
 * 4. call_llm detection: Intercept mcp__session__call_llm
 * 5. Input transforms: Path expansion, config validation, skill qualification, metadata stripping
 * 6. Ask-mode prompt decision: Determine if user approval is needed
 */

import { CREATE_PROJECT_TOOL, describeCreateProjectForPrompt } from './create-project-call.ts';
import { lookupWorkerForPrompt, resolveSessionRole, type SessionRole, type WorkerSnapshot } from '../session-role.ts';
import {
  CREATE_WORKER_TOOL, UPDATE_WORKER_TOOL, commandNamesWorkerFiles, describeCreateWorkerForPrompt, describeUpdateWorkerForPrompt,
  isSubstantiveWorkerUpdate, isWorkerFileWritePath, workerToolDenial,
} from './worker-tool-call.ts';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { expandPath } from '../../utils/paths.ts';
import {
  detectConfigFileType,
  detectAppConfigFileType,
  validateConfigFileContent,
  formatValidationResult,
  type ConfigFileDetection,
} from '../../config/validators.ts';
import {
  CLI_DOMAIN_POLICIES,
  CRAFT_AGENTS_CLI_BASH_GUARD_SCOPE_ENTRIES,
  CRAFT_AGENTS_CLI_WORKSPACE_SCOPE_ENTRIES,
  type CliDomainNamespace,
} from '../../config/cli-domains.ts';
import { FEATURE_FLAGS } from '../../feature-flags.ts';
import { AGENTS_PLUGIN_NAME } from '../../skills/types.ts';
import { GLOBAL_AGENT_SKILLS_DIR, PROJECT_AGENT_SKILLS_DIR } from '../../skills/storage.ts';
import {
  shouldAllowToolInMode,
  isReadOnlyBashCommandWithConfig,
  getPermissionModeDiagnostics,
  resolveEffectivePermissionMode,
  PERMISSION_MODE_CONFIG,
  matchesAllowedWritePath,
  type PermissionMode,
} from '../mode-manager.ts';
import { evaluateApiEndpointPolicy, evaluateMcpToolPolicy } from '../source-policy.ts';
import { permissionsConfigCache, type PermissionsContext } from '../permissions-config.ts';
import { parsePermissionMode, PERMISSION_MODE_ORDER } from '../mode-types.ts';
import type { PrerequisiteCheckResult } from './prerequisite-manager.ts';
import { getBashRememberKey, getFileWriteRememberKey, getNetworkCommandHosts, type PermissionRemember } from './permission-remember.ts';
import { rewriteBashWithRtk } from './rtk-rewrite.ts';
import { currentProtectedReadPaths } from './current-protected-paths.ts';
import { findProtectedRead, type ProtectedReadHit } from './protected-reads.ts';
import { toolPaths } from './private-tool-access.ts';
import { CHANGED_FILE, isVerifiedProtectedRead, readVerifiedTextSync } from './verified-read.ts';
import { getSessionDataPath, getSessionPath } from '../../sessions/storage.ts';
import { assertMediaOptionsAllowed, MediaStore, resolveMediaInputPathDetailed } from '../../media/store.ts';
import { getSessionScopedToolCallbacks } from '../session-scoped-tool-callback-registry.ts';
import { MEDIA_INPUT_ROOT_CLASSES, mediaInputAllowedDirs, type MediaInputRootClass } from '../../media/input-dirs.ts';
import { resolveMediaConnection, sanitizeMediaSelection } from '../../media/service.ts';
import type { MediaRole } from '../../media/types.ts';
import type { SessionInfo } from '@craft-agent/session-tools-core';
import { parseSimpleCommand } from '../bash-validator.ts';

// ============================================================
// TYPES
// ============================================================

export interface PreToolUseContext {
  /** Current working directory or workspace root */
  workspaceRootPath: string;
  /** Workspace ID for skill qualification */
  workspaceId: string;
  /** Debug callback */
  onDebug?: (message: string) => void;
}

export interface PathExpansionResult {
  /** Whether any paths were modified */
  modified: boolean;
  /** The updated input (or original if not modified) */
  input: Record<string, unknown>;
}

export interface SkillQualificationResult {
  /** Whether the skill name was qualified */
  modified: boolean;
  /** The updated input */
  input: Record<string, unknown>;
}

export interface MetadataStrippingResult {
  /** Whether metadata was stripped */
  modified: boolean;
  /** The cleaned input */
  input: Record<string, unknown>;
}

export interface ConfigValidationResult {
  /** Whether validation passed */
  valid: boolean;
  /** Error message if validation failed */
  error?: string;
}

// ============================================================
// BUILT-IN TOOLS
// ============================================================

/** SDK built-in tools that should NOT have metadata stripped */
export const BUILT_IN_TOOLS = new Set([
  'Bash',
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'Task',
  'TodoWrite',
  'MultiEdit',
  'NotebookEdit',
  'KillShell',
  'SubmitPlan',
  'Skill',
  'SlashCommand',
  'TaskStop',
]);

/** Tools that operate on file paths */
export const FILE_PATH_TOOLS = new Set([
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'Glob',
  'Grep',
  'NotebookEdit',
]);

/** Tools that can write config files */
export const CONFIG_WRITE_TOOLS = new Set(['Write', 'Edit']);

/** File tools blocked for labels domain. */
export const LABELS_BLOCKED_FILE_TOOLS = new Set(['Read', 'Write', 'Edit']);


// ============================================================
// PATH EXPANSION
// ============================================================

/**
 * Expand ~ paths in file tool inputs.
 *
 * Handles multiple path parameters:
 * - file_path: Used by Read, Write, Edit, MultiEdit
 * - notebook_path: Used by NotebookEdit
 * - path: Used by Glob, Grep
 *
 * @param toolName - The SDK tool name
 * @param input - The tool input object
 * @param onDebug - Optional debug callback
 * @returns PathExpansionResult with modified flag and updated input
 */
export function expandToolPaths(
  toolName: string,
  input: Record<string, unknown>,
  onDebug?: (message: string) => void
): PathExpansionResult {
  if (!FILE_PATH_TOOLS.has(toolName)) {
    return { modified: false, input };
  }

  let updatedInput: Record<string, unknown> | null = null;

  // Expand file_path if present and starts with ~
  if (typeof input.file_path === 'string' && input.file_path.startsWith('~')) {
    const expandedPath = expandPath(input.file_path);
    onDebug?.(`Expanding path: ${input.file_path} → ${expandedPath}`);
    updatedInput = { ...input, file_path: expandedPath };
  }

  // Expand notebook_path if present and starts with ~
  if (typeof input.notebook_path === 'string' && input.notebook_path.startsWith('~')) {
    const expandedPath = expandPath(input.notebook_path);
    onDebug?.(`Expanding notebook path: ${input.notebook_path} → ${expandedPath}`);
    updatedInput = { ...(updatedInput || input), notebook_path: expandedPath };
  }

  // Expand path if present and starts with ~ (for Glob, Grep)
  if (typeof input.path === 'string' && input.path.startsWith('~')) {
    const expandedPath = expandPath(input.path);
    onDebug?.(`Expanding search path: ${input.path} → ${expandedPath}`);
    updatedInput = { ...(updatedInput || input), path: expandedPath };
  }

  return {
    modified: updatedInput !== null,
    input: updatedInput || input,
  };
}

// ============================================================
// SKILL QUALIFICATION
// ============================================================

/**
 * Ensure skill names are fully-qualified with the correct plugin prefix.
 *
 * The SDK resolves skills as `pluginName:skillSlug` where the plugin name is
 * read from `.claude-plugin/plugin.json` `name` field. Skills can live in 3 tiers:
 *   1. Workspace: {workspaceRoot}/skills/{slug}/ → plugin name from plugin.json
 *   2. Project:   {workingDir}/.agents/skills/{slug}/ → plugin name = ".agents"
 *   3. Global:    ~/.agents/skills/{slug}/ → plugin name = ".agents"
 *
 * This function resolves the bare slug to the correct plugin prefix by checking
 * which directory actually contains the skill. It also handles re-qualifying
 * skills that were incorrectly qualified by the UI (which always uses the
 * workspace slug, even for global/project skills).
 *
 * @param input - The Skill tool input ({ skill: string, args?: string })
 * @param workspaceSlug - The workspace slug (from .claude-plugin/plugin.json name)
 * @param workspaceRootPath - Absolute path to the workspace root
 * @param workingDirectory - Absolute path to the current working directory (optional)
 * @param onDebug - Optional debug callback
 * @returns SkillQualificationResult with modified flag and updated input
 */
export function qualifySkillName(
  input: Record<string, unknown>,
  workspaceSlug: string,
  workspaceRootPath?: string,
  workingDirectory?: string,
  onDebug?: (message: string) => void
): SkillQualificationResult {
  const skill = input.skill as string | undefined;
  if (!skill) return { modified: false, input };

  // Extract the bare slug — strip any existing qualifier (e.g. "CraftAgentWS:commit" → "commit")
  const bareSlug = skill.includes(':') ? skill.split(':').pop()! : skill;
  if (!bareSlug) return { modified: false, input };

  // If we don't have the workspace root path, fall back to simple workspace-only qualification
  if (!workspaceRootPath) {
    if (skill.includes(':')) return { modified: false, input };
    const qualifiedSkill = `${workspaceSlug}:${skill}`;
    onDebug?.(`Skill tool: qualified "${skill}" → "${qualifiedSkill}" (legacy fallback)`);
    return { modified: true, input: { ...input, skill: qualifiedSkill } };
  }

  // Resolve which plugin tier contains this skill by checking SKILL.md existence
  const resolvedSkill = resolveSkillPlugin(bareSlug, workspaceSlug, workspaceRootPath, workingDirectory);

  if (resolvedSkill === skill) {
    // Already correctly qualified
    return { modified: false, input };
  }

  onDebug?.(`Skill tool: qualified "${skill}" → "${resolvedSkill}"`);
  return {
    modified: true,
    input: { ...input, skill: resolvedSkill },
  };
}

/**
 * Resolve a skill slug to its fully-qualified plugin:slug name by checking
 * which plugin directory actually contains the skill.
 */
function resolveSkillPlugin(
  bareSlug: string,
  workspaceSlug: string,
  workspaceRootPath: string,
  workingDirectory?: string,
): string {
  // Priority order matches loadAllSkills: project (highest) > workspace > global (lowest)

  // 1. Project: {workingDir}/.agents/skills/{slug}/SKILL.md
  if (workingDirectory && existsSync(join(workingDirectory, PROJECT_AGENT_SKILLS_DIR, bareSlug, 'SKILL.md'))) {
    return `${AGENTS_PLUGIN_NAME}:${bareSlug}`;
  }

  // 2. Workspace: {workspaceRoot}/skills/{slug}/SKILL.md
  if (existsSync(join(workspaceRootPath, 'skills', bareSlug, 'SKILL.md'))) {
    return `${workspaceSlug}:${bareSlug}`;
  }

  // 3. Global: ~/.agents/skills/{slug}/SKILL.md
  if (existsSync(join(GLOBAL_AGENT_SKILLS_DIR, bareSlug, 'SKILL.md'))) {
    return `${AGENTS_PLUGIN_NAME}:${bareSlug}`;
  }

  // Fallback: assume workspace plugin (original behavior)
  return `${workspaceSlug}:${bareSlug}`;
}

// ============================================================
// MCP METADATA STRIPPING
// ============================================================

/**
 * Strip _intent and _displayName metadata from tool inputs.
 *
 * These fields are injected into all tool schemas by the network interceptor
 * so Claude provides semantic intent for UI display. They must be stripped
 * before execution to avoid SDK validation errors and MCP server rejections.
 *
 * The extraction for UI happens in tool-matching.ts BEFORE this stripping.
 *
 * @param toolName - The tool name
 * @param input - The tool input object
 * @param onDebug - Optional debug callback
 * @returns MetadataStrippingResult with modified flag and cleaned input
 */
export function stripToolMetadata(
  toolName: string,
  input: Record<string, unknown>,
  onDebug?: (message: string) => void
): MetadataStrippingResult {
  const hasMetadata = '_intent' in input || '_displayName' in input;

  if (!hasMetadata) {
    return { modified: false, input };
  }

  // Strip the metadata fields
  const { _intent, _displayName, ...cleanInput } = input;
  onDebug?.(`Stripped tool metadata from ${toolName}: _intent=${!!_intent}, _displayName=${!!_displayName}`);

  return {
    modified: true,
    input: cleanInput,
  };
}

/**
 * @deprecated Use stripToolMetadata instead. This alias is kept for backwards compatibility.
 */
export const stripMcpMetadata = stripToolMetadata;

// ============================================================
// CONFIG FILE VALIDATION
// ============================================================

/**
 * Validate config file writes before they happen.
 *
 * For Write/Edit operations on workspace config files, validates the
 * resulting content before allowing the write to proceed. This prevents
 * invalid configs from ever reaching disk.
 *
 * Validates:
 * - sources/{slug}/config.json
 * - skills/{slug}/SKILL.md
 * - statuses/config.json
 * - permissions.json
 * - theme.json
 * - tool-icons/tool-icons.json
 *
 * @param toolName - 'Write' or 'Edit'
 * @param input - The tool input (with expanded paths)
 * @param workspaceRootPath - The workspace root path for detection
 * @param onDebug - Optional debug callback
 * @returns ConfigValidationResult with valid flag and optional error
 */
export function validateConfigWrite(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRootPath: string,
  onDebug?: (message: string) => void
): ConfigValidationResult {
  if (!CONFIG_WRITE_TOOLS.has(toolName)) {
    return { valid: true };
  }

  const filePath = input.file_path as string | undefined;
  if (!filePath) {
    return { valid: true };
  }

  // Check workspace-scoped configs first, then app-level configs
  const detection: ConfigFileDetection | null =
    detectConfigFileType(filePath, workspaceRootPath) ?? detectAppConfigFileType(filePath);

  if (!detection) {
    // Not a config file - allow
    return { valid: true };
  }

  let contentToValidate: string | null = null;

  if (toolName === 'Write') {
    // For Write, the full file content is in input.content
    contentToValidate = input.content as string;
  } else if (toolName === 'Edit') {
    // For Edit, simulate the replacement on the current file content
    try {
      const currentContent = readVerifiedTextSync(filePath);
      const oldString = input.old_string as string;
      const newString = input.new_string as string;
      const replaceAll = input.replace_all as boolean | undefined;
      contentToValidate = replaceAll
        ? currentContent.replaceAll(oldString, newString)
        : currentContent.replace(oldString, newString);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { valid: true };
      return { valid: false, error: `Cannot verify the current config at ${detection.displayFile}.` };
    }
  }

  if (!contentToValidate) {
    return { valid: true };
  }

  const validationResult = validateConfigFileContent(detection, contentToValidate);

  if (validationResult && !validationResult.valid) {
    onDebug?.(
      `Config validation blocked ${toolName} to ${detection.displayFile}: ${validationResult.errors.length} errors`
    );
    return {
      valid: false,
      error: `Cannot write invalid config to ${detection.displayFile}.\n\n${formatValidationResult(validationResult)}\n\nFix the errors above and try again.`,
    };
  }

  return { valid: true };
}

function buildCliDomainBlockMessage(namespace: CliDomainNamespace, context: string): string {
  const policy = CLI_DOMAIN_POLICIES[namespace]
  const noun = namespace === 'automation' ? 'automation' : namespace
  const quickExamplesHeading = namespace === 'label' ? 'Quick examples:' : 'Examples:'

  return [
    `${context}`,
    `Use \`muskeg-hub ${namespace} ...\` instead.`,
    `Run \`${policy.helpCommand}\` for the full ${noun} command reference.`,
    '',
    quickExamplesHeading,
    ...policy.quickExamples.map(example => `  ${example}`),
  ].join('\n')
}

function getWorkspaceRelativePath(
  filePath: string,
  workspaceRootPath: string,
  workingDirectory?: string,
): string | null {
  const normalizedWorkspaceRoot = resolve(workspaceRootPath).replace(/\\/g, '/').replace(/\/?$/, '/');
  const resolvedPath = filePath.startsWith('/')
    ? resolve(filePath)
    : resolve(workingDirectory ?? workspaceRootPath, filePath);
  const normalizedPath = resolvedPath.replace(/\\/g, '/');
  if (!normalizedPath.startsWith(normalizedWorkspaceRoot)) return null;

  return normalizedPath.slice(normalizedWorkspaceRoot.length);
}

function matchesPathScope(relativePath: string, scope: string): boolean {
  if (scope.endsWith('/**')) {
    const prefix = scope.slice(0, -3)
    return relativePath === prefix || relativePath.startsWith(`${prefix}/`)
  }

  if (scope.includes('*')) {
    const escaped = scope
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '[^/]+')
    return new RegExp(`^${escaped}$`).test(relativePath)
  }

  return relativePath === scope
}

function detectCliNamespaceFromConfigDetection(detection: ConfigFileDetection): CliDomainNamespace | null {
  if (detection.type === 'labels') return 'label'
  if (detection.type === 'automations') return 'automation'
  if (detection.type === 'source') return 'source'
  if (detection.type === 'skill') return 'skill'
  return null
}

/**
 * For selected config domains, enforce CLI usage instead of direct file operations.
 * - labels/**: strict block on Read/Write/Edit
 * - sources/{slug}/config.json: redirect on Write/Edit
 * - skills/{slug}/SKILL.md: redirect on Write/Edit
 * - automations.json: redirect on Write/Edit
 */
export function getConfigCliRedirect(
  toolName: string,
  input: Record<string, unknown>,
  workspaceRootPath: string,
  workingDirectory?: string,
): { message: string } | null {
  const filePath = input.file_path as string | undefined;

  if (filePath && LABELS_BLOCKED_FILE_TOOLS.has(toolName)) {
    const relativePath = getWorkspaceRelativePath(filePath, workspaceRootPath, workingDirectory)
    if (relativePath) {
      const labelsScopeMatch = CRAFT_AGENTS_CLI_WORKSPACE_SCOPE_ENTRIES.find(
        entry => entry.namespace === 'label' && matchesPathScope(relativePath, entry.scope)
      )
      if (labelsScopeMatch) {
        return {
          message: buildCliDomainBlockMessage(
            'label',
            `Direct ${toolName} operations in labels/ are blocked.`
          ),
        }
      }
    }
  }

  if (!CONFIG_WRITE_TOOLS.has(toolName)) return null;
  if (!filePath) return null;

  const detection =
    detectConfigFileType(filePath, workspaceRootPath) ?? detectAppConfigFileType(filePath);
  if (!detection) return null;

  const namespace = detectCliNamespaceFromConfigDetection(detection)
  if (!namespace) return null

  return {
    message: buildCliDomainBlockMessage(
      namespace,
      `Direct ${toolName} operations in ${detection.displayFile} are blocked.`
    ),
  }
}

const CLI_BASH_GUARD_EXEMPT_NAMESPACES = new Set(['label', 'automation', 'source', 'skill']);

/**
 * Block bash commands that operate on guarded config paths unless they use Muskeg Hub CLI commands
 * (`muskeg-hub`, or the legacy `craft-agent` alias).
 * Current guarded domains in Bash are declared in shared CLI domain policy.
 */
export function getConfigDomainBashRedirect(
  input: Record<string, unknown>,
  workspaceRootPath: string,
  workingDirectory?: string,
): { message: string } | null {
  const command = typeof input.command === 'string' ? input.command.trim() : '';
  if (!command) return null;

  // Exempt only a single plain CLI command. Chained/compound commands
  // (`craft-agent label list; cat labels/x.json`) must still be checked.
  const simple = parseSimpleCommand(command);
  if (
    simple
    && (simple[0] === 'muskeg-hub' || simple[0] === 'craft-agent')
    && CLI_BASH_GUARD_EXEMPT_NAMESPACES.has(simple[1] ?? '')
  ) {
    return null;
  }

  const baseDir = resolve(workingDirectory ?? workspaceRootPath);
  const tokenRegex = /'([^']+)'|"([^"]+)"|([^\s'";|&()<>]+)/g;
  const candidates: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(command)) !== null) {
    const candidate = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!candidate) continue;
    if (!candidate.includes('/') && !candidate.includes('\\') && !candidate.endsWith('.json') && !candidate.endsWith('.jsonl')) {
      continue;
    }
    candidates.push(candidate);
  }

  const bashGuardEntries: Array<{ namespace: CliDomainNamespace; scope: string }> = CRAFT_AGENTS_CLI_BASH_GUARD_SCOPE_ENTRIES

  for (const candidate of candidates) {
    const relativePath = getWorkspaceRelativePath(candidate, workspaceRootPath, baseDir);
    if (!relativePath) continue;

    for (const entry of bashGuardEntries) {
      if (!matchesPathScope(relativePath, entry.scope)) continue

      const context = entry.namespace === 'label'
        ? 'Direct Bash operations targeting the workspace labels/ folder are blocked.'
        : `Direct Bash operations targeting \`${relativePath}\` are blocked.`

      return {
        message: buildCliDomainBlockMessage(entry.namespace, context),
      }
    }
  }

  return null;
}

// ============================================================
// CENTRALIZED PRETOOLUSE PIPELINE
// ============================================================

/**
 * Discriminated union result from `runPreToolUseChecks()`.
 * Each agent translates these into its SDK-specific format via a simple switch.
 */
export type PreToolUseCheckResult =
  | { type: 'allow' }
  | { type: 'modify'; input: Record<string, unknown> }
  | { type: 'block'; reason: string; source?: 'prerequisite' }
  | {
      type: 'prompt';
      promptType: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval';
      description: string;
      command?: string;
      modifiedInput?: Record<string, unknown>;
      appName?: string;
      reason?: string;
      impact?: string;
      requiresSystemPrompt?: boolean;
      rememberForMinutes?: number;
      commandHash?: string;
      approvalTtlSeconds?: number;
      /** What an "Always Allow" answer stores. Absent: the prompt cannot be remembered. */
      remember?: PermissionRemember;
    }
  | { type: 'source_activation_needed'; sourceSlug: string; sourceExists: boolean }
  | { type: 'call_llm_intercept'; input: Record<string, unknown> }
  | { type: 'spawn_session_intercept'; input: Record<string, unknown> };

/**
 * Input for `runPreToolUseChecks()`. Each agent builds this from its SDK-specific
 * hook input. All fields needed for the pipeline are normalized here.
 */
export interface PreToolUseInput {
  /** SDK-normalized tool name (PascalCase for built-in, mcp__server__tool for MCP) */
  toolName: string;
  /** Tool input object */
  input: Record<string, unknown>;
  /** Current session ID */
  sessionId: string;
  /** Current permission mode */
  permissionMode: PermissionMode;
  /** Absolute path to workspace root */
  workspaceRootPath: string;
  /** Workspace ID or slug for skill qualification */
  workspaceId: string;
  /** Plans folder path for the session (writes allowed in explore mode) */
  plansFolderPath?: string;
  /** Data folder path (writes allowed in explore mode for transform_data output) */
  dataFolderPath?: string;
  /** Working directory override (for skill resolution) */
  workingDirectory?: string;
  /** Whether Read accepts Pi-specific path aliases and filename variants. */
  piReadPaths?: boolean;
  /** Currently active source slugs */
  activeSourceSlugs: string[];
  /** All available sources (for source-exists check) */
  allSourceSlugs: string[];
  /** Whether the agent supports source activation (has onSourceActivationRequest callback) */
  hasSourceActivation: boolean;
  /** PermissionManager for session-scoped whitelists */
  permissionManager: PermissionManagerLike;
  /** PrerequisiteManager for guide.md checking */
  prerequisiteManager?: PrerequisiteManagerLike;
  /** Backend metadata (e.g. Pi forwards intent / displayName via input.metadata) */
  backendMetadata?: { intent?: string; displayName?: string };
  /** Keep `_intent` on source tools: Claude's source proxies require it and take it out themselves */
  keepSourceToolIntent?: boolean;
  /** RTK Bash-rewrite context (undefined when toggle is off or rtk binary missing) */
  rtkContext?: import('./rtk-rewrite.ts').RtkContext;
  /**
   * Set by the host (never from tool input) when a file write deletes or moves a file
   * (Codex patches): Ask never remembers it, Guarded checks it inside the project too.
   */
  fileOperation?: FileOperation;
  /**
   * The session's part in a delegated line (worker, delegated, user). Adapters pass it; when they
   * don't, the gate asks the session manager's resolver, so a worker call can't skip the worker
   * rules by omitting it (R7, fail closed).
   */
  sessionRole?: SessionRole;
  /** Debug callback */
  onDebug?: (message: string) => void;
}

/** Why a protected read is stopped, in words for the agent and the user. */
function describeProtectedRead(hit: ProtectedReadHit): string {
  switch (hit.reason) {
    case 'working-directory':
      return `This searches ${hit.path} recursively, and that folder contains Muskeg Hub's private settings or credentials. Narrow the search to a specific project folder (pass that path instead of a parent folder or the home folder).`;
    case 'unresolvable':
      return `Muskeg Hub cannot tell which files this reads (${hit.path}: a previous directory, popd, /proc/self or a similar indirection), so it is treated as reading Muskeg Hub's private settings or credentials. Use plain absolute paths.`;
    case 'too-complex':
      return 'This is too long or complex for Muskeg Hub to check for reads of its private settings or credentials. Split it into smaller commands.';
    default:
      return `This reads ${hit.path}, which holds Muskeg Hub's private settings or credentials.`;
  }
}

/** A file change that removes or relocates a file, beyond writing its content. */
export type FileOperation =
  | { kind: 'delete' }
  /** The source side of a move: the file disappears from `file_path`. */
  | { kind: 'move-from'; to: string }
  /** The destination side of a move: `from` arrives at `file_path`. */
  | { kind: 'move-to'; from: string };

/** Prompt text for a delete or move of `path` (`undefined` for a plain write). */
export function describeFileOperation(path: string, op: FileOperation | undefined): string | undefined {
  if (!op) return undefined;
  if (op.kind === 'delete') return `Delete: ${path}`;
  if (op.kind === 'move-from') return `Move: ${path} → ${op.to}`;
  return `Move: ${op.from} → ${path}`;
}

/**
 * Whether the call removes a file from `file_path` (a delete, or the source of a move).
 * Like `rm` and `mv`, these are never covered by "Always Allow": the user approves each one.
 */
export function removesFile(op: FileOperation | undefined): boolean {
  return op?.kind === 'delete' || op?.kind === 'move-from';
}

/**
 * Minimal interface for PermissionManager that runPreToolUseChecks() depends on.
 * This keeps the pipeline testable without importing the full PermissionManager.
 */
export interface PermissionManagerLike {
  isCommandWhitelisted(command: string): boolean;
  getBaseCommand(command: string): string;
  isDomainWhitelisted(domain: string): boolean;
}

/**
 * Minimal interface for PrerequisiteManager.
 */
export interface PrerequisiteManagerLike {
  checkPrerequisites(toolName: string): PrerequisiteCheckResult;
  /** Bash's check: files the command prints (cat, head, sed -n …) count as read. */
  checkBashPrerequisites(command: string): PrerequisiteCheckResult;
}

/** Built-in MCP servers that are always available (not user sources) */
const BUILT_IN_MCP_SERVERS = new Set(['session']);

/** File write tools that require permission in ask mode */
const FILE_WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/**
 * Centralized PreToolUse pipeline.
 *
 * Synchronous except for the final result — all async work (source activation,
 * user prompting) is handled by the calling agent based on the result type.
 *
 * Pipeline:
 * 1. Permission mode check (shouldAllowToolInMode)
 * 2. Source blocking (inactive MCP sources)
 * 3. Prerequisite check (guide.md before source tools)
 * 4. call_llm interception
 * 5. Input transforms (paths, config validation, skills, metadata)
 * 6. Ask-mode prompt decision
 *
 * @returns A discriminated union that the agent translates to its SDK format
 */
function withPermissionModeContext(reason: string, sessionId: string, effectiveMode: PermissionMode): string {
  if (reason.includes('Effective mode:')) return reason;

  const diagnostics = getPermissionModeDiagnostics(sessionId);
  const modeDisplayName = PERMISSION_MODE_CONFIG[effectiveMode]?.displayName ?? effectiveMode;
  return [
    reason,
    '',
    `Effective mode: ${modeDisplayName}`,
    `Last mode change: ${diagnostics.lastChangedBy} at ${diagnostics.lastChangedAt} (modeVersion=${diagnostics.modeVersion})`,
  ].join('\n');
}

export function runPreToolUseChecks(ctx: PreToolUseInput): PreToolUseCheckResult {
  const {
    toolName,
    input,
    sessionId,
    permissionMode,
    workspaceRootPath,
    workspaceId,
    plansFolderPath,
    dataFolderPath,
    workingDirectory,
    activeSourceSlugs,
    allSourceSlugs,
    hasSourceActivation,
    permissionManager,
    prerequisiteManager,
    backendMetadata,
    onDebug,
  } = ctx;

  // Build permissions context for custom permissions.json rules
  const permissionsContext: PermissionsContext = {
    workspaceRootPath,
    activeSourceSlugs,
  };

  // Canonical mode source of truth for this session.
  // Keep incoming permissionMode only for mismatch diagnostics.
  const diagnostics = getPermissionModeDiagnostics(sessionId);
  // Guarded without an active risk check behaves as Ask (see resolveEffectivePermissionMode).
  const effectivePermissionMode = resolveEffectivePermissionMode(diagnostics.permissionMode);

  if (permissionMode !== effectivePermissionMode) {
    onDebug?.(
      `[ModeSync] sessionId=${sessionId} incomingMode=${permissionMode} effectiveMode=${effectivePermissionMode} ` +
      `modeVersion=${diagnostics.modeVersion} changedBy=${diagnostics.lastChangedBy} changedAt=${diagnostics.lastChangedAt}`
    );
  }

  // ============================================================
  // 0a. TEAM WORKERS: role rules (R5, R7, R11)
  // ============================================================
  const role: SessionRole = ctx.sessionRole ?? resolveSessionRole(sessionId);
  if (role === 'worker') {
    // Default-deny of session tools off the worker list, and of every delegation tool, in every mode
    const denial = workerToolDenial(toolName);
    if (denial) {
      onDebug?.(`Worker session: blocking ${toolName}`);
      return { type: 'block', reason: denial };
    }
  }
  if (role === 'worker' || role === 'delegated') {
    // Worker files and TEAM.md are changed through the worker tools, never by an agent in a delegated
    // line. A hard block for the file tools; a shell command naming them goes to the user (never the
    // decision model) like a protected read. Execute runs shell commands without prompts by definition.
    if (FILE_WRITE_TOOLS.has(toolName)) {
      const path = typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : '';
      if (isWorkerFileWritePath(path, workspaceRootPath, workingDirectory)) {
        return {
          type: 'block',
          reason: 'Worker files and TEAM.md are changed with the worker tools (create_worker, update_worker, archive_worker) or by the user in Settings, not by editing files. This session cannot write them.',
        };
      }
    } else if ((toolName === 'Bash' || toolName === 'Monitor') && effectivePermissionMode !== 'allow-all' && effectivePermissionMode !== 'safe') {
      const command = typeof input.command === 'string' ? input.command : '';
      if (command && commandNamesWorkerFiles(command)) {
        const readOnly = isReadOnlyBashCommandWithConfig(command, permissionsConfigCache.getMergedConfig(permissionsContext));
        if (!readOnly) {
          return {
            type: 'prompt',
            promptType: 'bash',
            description: `Execute: ${command} · names worker files or TEAM.md`,
            command,
            reason: 'This command names a worker file or a TEAM.md. Agents in a delegated line may not change those without you seeing it.',
          };
        }
      }
    }
  }

  // ============================================================
  // 0. PROTECTED READS (#20)
  // ============================================================
  // Commands and read tools must not read Craft's secrets or the Codex profile without the user
  // seeing it, even when they are otherwise auto-allowed (read-only `cat`/`grep` patterns, which
  // live in the user's own permissions/default.json, or a remembered command). Explore denies;
  // Ask and Guarded always prompt (never remembered, never left to the decision model). Execute
  // runs everything without prompts by definition and is not checked here: for Codex, the
  // sandbox's deny-read is the guarantee in every mode.
  // Session tools that read files in the server (call_llm attachments, ...) are checked here,
  // before call_llm's intercept below.
  if (effectivePermissionMode !== 'allow-all') {
    let hit = findProtectedRead(toolName, input, {
      protectedPaths: currentProtectedReadPaths(),
      cwd: workingDirectory ?? workspaceRootPath,
      sessionDir: getSessionPath(workspaceRootPath, sessionId),
    });
    if (!hit && toolName === 'Read') {
      const candidate = ctx.piReadPaths ? input.path ?? input.file_path : input.file_path ?? input.path;
      if (typeof candidate === 'string' && candidate) {
        const cwd = workingDirectory ?? workspaceRootPath;
        let candidates: string[];
        try {
          candidates = toolPaths(candidate, ctx.piReadPaths ?? false, true);
        } catch {
          return { type: 'block', reason: 'Could not resolve the Read path.' };
        }
        for (const variant of candidates) {
          // Retain the raw spelling so the OS resolves any symlinks before subsequent .. segments.
          const path = isAbsolute(variant) ? variant : cwd + sep + variant;
          try {
            if (isVerifiedProtectedRead(path)) {
              hit = { reason: 'protected', path };
              break;
            }
          } catch (error) {
            if (error instanceof Error && (error.message === CHANGED_FILE || (error as NodeJS.ErrnoException).code === 'ELOOP')) {
              return { type: 'block', reason: CHANGED_FILE };
            }
            // Leave missing, unsupported and ordinary filesystem errors to the SDK.
          }
        }
      }
    }
    if (hit) {
      onDebug?.(`Protected read (${hit.reason}): ${toolName} → ${hit.path}`);
      const why = describeProtectedRead(hit);
      if (effectivePermissionMode === 'safe') {
        return {
          type: 'block',
          reason: withPermissionModeContext(
            `${why} Explore mode does not run it. If it is really needed, ask the user to switch to Ask mode.`,
            sessionId, effectivePermissionMode,
          ),
        };
      }
      const shell = toolName === 'Bash' || toolName === 'Monitor';
      const command = shell && typeof input.command === 'string' ? input.command : hit.path;
      const label = hit.reason === 'too-complex' ? 'too complex to check' : hit.reason === 'unresolvable' ? 'reads unknown files' : `reads protected ${hit.path}`;
      return {
        type: 'prompt',
        promptType: shell ? 'bash' : 'file_write',
        description: shell ? `Execute: ${command} · ${label}` : `${toolName}: ${hit.path} · ${hit.reason === 'protected' ? 'protected' : label}`,
        command,
        reason: why,
      };
    }
  }

  // ============================================================
  // 1. PERMISSION MODE CHECK
  // ============================================================
  const modeResult = shouldAllowToolInMode(
    toolName,
    input,
    effectivePermissionMode,
    { plansFolderPath, dataFolderPath, permissionsContext }
  );

  if (!modeResult.allowed) {
    const reasonWithContext = withPermissionModeContext(modeResult.reason, sessionId, effectivePermissionMode);
    onDebug?.(`Permission mode ${effectivePermissionMode}: blocking ${toolName} — ${reasonWithContext}`);
    return { type: 'block', reason: reasonWithContext };
  }

  // ============================================================
  // 2. SOURCE BLOCKING (inactive MCP sources)
  // ============================================================
  if (toolName.startsWith('mcp__')) {
    const parts = toolName.split('__');
    const serverName = parts[1];
    if (parts.length >= 3 && serverName && !BUILT_IN_MCP_SERVERS.has(serverName)) {
      const isActive = activeSourceSlugs.includes(serverName);
      if (!isActive) {
        const sourceExists = allSourceSlugs.includes(serverName);
        onDebug?.(`Source "${serverName}" not active (exists=${sourceExists}, hasActivation=${hasSourceActivation})`);
        return {
          type: 'source_activation_needed',
          sourceSlug: serverName,
          sourceExists,
        };
      }
    }
  }

  // ============================================================
  // 3. PREREQUISITE CHECK (guide.md before source tools)
  // ============================================================
  if (prerequisiteManager) {
    // A shell read of a guide or skill file (cat, head, sed -n) counts like the Read tool.
    // Pi's `bash` tool arrives here as "Bash" too (PI_TOOL_NAME_MAP).
    const prereqResult = toolName === 'Bash'
      ? prerequisiteManager.checkBashPrerequisites(typeof input.command === 'string' ? input.command : '')
      : prerequisiteManager.checkPrerequisites(toolName);
    if (!prereqResult.allowed) {
      return { type: 'block', reason: prereqResult.blockReason!, source: 'prerequisite' };
    }
  }

  // ============================================================
  // 4. CALL_LLM / SPAWN_SESSION INTERCEPTION
  // ============================================================
  if (toolName === 'mcp__session__call_llm') {
    return { type: 'call_llm_intercept', input };
  }
  if (toolName === 'mcp__session__spawn_session') {
    return { type: 'spawn_session_intercept', input };
  }

  // ============================================================
  // 5. INPUT TRANSFORMS
  // ============================================================
  let currentInput = input;
  let wasModified = false;

  // 5a. Path expansion
  const pathResult = expandToolPaths(toolName, currentInput, onDebug);
  if (pathResult.modified) {
    currentInput = pathResult.input;
    wasModified = true;
  }

  // 5b. Config-domain Bash guard (block direct labels/automations path operations unless using the Muskeg Hub CLI)
  if (FEATURE_FLAGS.craftAgentsCli && toolName === 'Bash') {
    const configDomainBashRedirect = getConfigDomainBashRedirect(currentInput, workspaceRootPath, workingDirectory);
    if (configDomainBashRedirect) {
      return { type: 'block', reason: configDomainBashRedirect.message };
    }
  }

  // 5c. Config file validation
  const configResult = validateConfigWrite(toolName, currentInput, workspaceRootPath, onDebug);
  if (!configResult.valid) {
    return { type: 'block', reason: configResult.error! };
  }

  // 5d. Config file CLI redirect (labels + automations)
  if (FEATURE_FLAGS.craftAgentsCli) {
    const cliRedirect = getConfigCliRedirect(toolName, currentInput, workspaceRootPath, workingDirectory);
    if (cliRedirect) {
      return { type: 'block', reason: cliRedirect.message };
    }
  }

  // 5e. Skill qualification
  if (toolName === 'Skill') {
    const skillResult = qualifySkillName(
      currentInput,
      workspaceId,
      workspaceRootPath,
      workingDirectory,
      onDebug
    );
    if (skillResult.modified) {
      currentInput = skillResult.input;
      wasModified = true;
    }
  }

  // 5f. Metadata stripping
  const metadataResult = stripToolMetadata(toolName, currentInput, onDebug);
  if (metadataResult.modified) {
    const serverName = toolName.startsWith('mcp__') ? toolName.split('__')[1] : undefined;
    const keepIntent = ctx.keepSourceToolIntent && serverName && activeSourceSlugs.includes(serverName) && '_intent' in currentInput;
    currentInput = keepIntent ? { ...metadataResult.input, _intent: currentInput._intent } : metadataResult.input;
    wasModified = true;
  }

  // 5g. RTK Bash rewrite (last input transform — flows into both 'modify' and 'prompt' results).
  // Permission decisions above and the ask-mode prompt below operate on the
  // ORIGINAL `input` parameter, so the LLM still believes it ran the original
  // command and our permission system gates the original command — only the
  // SDK's actual execution sees the rewritten form.
  if (ctx.rtkContext?.enabled && ctx.rtkContext.path) {
    const rtkResult = rewriteBashWithRtk(
      toolName,
      currentInput,
      ctx.rtkContext.path,
      ctx.rtkContext.exclude,
      onDebug,
    );
    if (rtkResult.modified) {
      currentInput = rtkResult.input;
      wasModified = true;
    }
  }

  // ============================================================
  // 6. ASK MODE PROMPT DECISION
  // ============================================================
  if (effectivePermissionMode === 'ask') {
    const promptInfo = shouldPromptInAskMode(
      toolName,
      input, // Use original input for permission decisions (before stripping)
      permissionManager,
      permissionsContext,
      plansFolderPath,
      onDebug,
      ctx.fileOperation,
      mediaInputContextFor(ctx),
      toolName === UPDATE_WORKER_TOOL && typeof input.workerId === 'string' ? lookupWorkerForPrompt(sessionId, input.workerId) : undefined,
    );
    if (promptInfo) {
      const adminWrappedInput =
        promptInfo.promptType === 'admin_approval' &&
        promptInfo.command &&
        typeof currentInput.command === 'string' &&
        process.platform === 'darwin'
          ? { ...currentInput, command: wrapCommandForMacAdminPrompt(promptInfo.command) }
          : undefined;

      return {
        type: 'prompt',
        promptType: promptInfo.promptType,
        description: promptInfo.description,
        command: promptInfo.command,
        modifiedInput: adminWrappedInput ?? (wasModified ? currentInput : undefined),
        appName: promptInfo.appName,
        reason: promptInfo.reason,
        impact: promptInfo.impact,
        requiresSystemPrompt: promptInfo.requiresSystemPrompt,
        rememberForMinutes: promptInfo.rememberForMinutes,
        commandHash: promptInfo.commandHash,
        approvalTtlSeconds: promptInfo.approvalTtlSeconds,
        remember: promptInfo.remember,
      };
    }
  }

  // ============================================================
  // RESULT
  // ============================================================
  if (wasModified) {
    return { type: 'modify', input: currentInput };
  }
  return { type: 'allow' };
}

// ============================================================
// ASK-MODE PROMPT DECISION (centralized across backends)
// ============================================================

interface PromptInfo {
  promptType: 'bash' | 'file_write' | 'mcp_mutation' | 'api_mutation' | 'admin_approval';
  description: string;
  command?: string;
  appName?: string;
  reason?: string;
  impact?: string;
  requiresSystemPrompt?: boolean;
  rememberForMinutes?: number;
  commandHash?: string;
  approvalTtlSeconds?: number;
  /** What an "Always Allow" answer stores: the same key the whitelist check below looks up. */
  remember?: PermissionRemember;
}

function hashCommand(command: string): string {
  return createHash('sha256').update(command, 'utf8').digest('hex');
}

function toDisplayName(token: string): string {
  return token.replace(/[-_]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

function classifyAdminApproval(command: string): PromptInfo | null {
  const trimmed = command.trim();
  const normalized = trimmed.toLowerCase();

  const brewInstallCask = normalized.match(/^brew\s+install\s+--cask\s+([^\s]+).*$/);
  if (brewInstallCask) {
    const appToken = brewInstallCask[1] ?? 'application';
    return {
      promptType: 'admin_approval',
      description: `Admin approval required for cask install: ${appToken}`,
      command: trimmed,
      appName: toDisplayName(appToken),
      reason: 'Homebrew needs admin access to complete post-install steps.',
      impact: 'May install files in /Applications and system-managed directories.',
      requiresSystemPrompt: process.platform === 'darwin',
      rememberForMinutes: 10,
      commandHash: hashCommand(trimmed),
      approvalTtlSeconds: 120,
    };
  }

  const brewUpgradeCask = normalized.match(/^brew\s+upgrade\s+--cask\s+([^\s]+).*$/);
  if (brewUpgradeCask) {
    const appToken = brewUpgradeCask[1] ?? 'application';
    return {
      promptType: 'admin_approval',
      description: `Admin approval required for cask upgrade: ${appToken}`,
      command: trimmed,
      appName: toDisplayName(appToken),
      reason: 'Homebrew needs admin access to replace app files in protected locations.',
      impact: 'May replace app binaries in /Applications and system-managed directories.',
      requiresSystemPrompt: process.platform === 'darwin',
      rememberForMinutes: 10,
      commandHash: hashCommand(trimmed),
      approvalTtlSeconds: 120,
    };
  }

  if (/^installer\s+-pkg\s+.+\s+-target\s+\//.test(normalized)) {
    return {
      promptType: 'admin_approval',
      description: 'Admin approval required for macOS installer package',
      command: trimmed,
      appName: 'Installer Package',
      reason: 'The installer writes files to protected system locations.',
      impact: 'May install system services, app files, or startup items.',
      requiresSystemPrompt: process.platform === 'darwin',
      rememberForMinutes: 5,
      commandHash: hashCommand(trimmed),
      approvalTtlSeconds: 120,
    };
  }

  return null;
}

function wrapCommandForMacAdminPrompt(command: string): string {
  // Escape for AppleScript shell string: \ -> \\, " -> \", $ -> \$
  const escaped = command
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$');

  return `osascript -e 'do shell script "${escaped}" with administrator privileges'`;
}

// ============================================================
// Media tool prompts (#32)
// ============================================================

/** The model and connection a media call will use, as resolveMediaConnection decides it. */
export interface ResolvedMediaModel {
  connection: string;
  model: string;
  /** Chosen in the chat's media picker (it wins over the requested model). */
  chosenInChat?: boolean;
}

/** What a media prompt needs to show the call as it will run (MediaStore.readImage, resolveMediaConnection). */
export interface MediaInputContext {
  /** Session data folder: `last` comes from its `media/index.json`. */
  dataFolderPath: string;
  /** Allowed folders, in mediaInputAllowedDirs() order (see MEDIA_INPUT_ROOT_CLASSES). */
  allowedDirs: readonly string[];
  /** Relative paths resolve against this (the working directory, else `<data>/media`). */
  baseDir?: string;
  /** The chat's media picker: a choice for the call's role is used instead of the requested model. */
  selection?: Partial<Record<string, { connection: string; model: string }>>;
  /** The model the call will use, when it could be resolved (needs the live session). */
  resolvedModel?: ResolvedMediaModel;
}

const MEDIA_TOOL_NAME = /^mcp__session__(generate_image|edit_image|generate_video)$/;

/**
 * The media context for a call, built from the same live session info that the tool's execution
 * reads (claude-context mediaContext()): working directory, media picker and connection. The
 * effective model is resolved with resolveMediaConnection, exactly as execution does, only when
 * that live info is available; without it (or when resolution fails, in which case execution fails
 * too and nothing is spent) the prompt falls back to the picker choice or the requested model.
 */
export function mediaInputContextFor(
  ctx: Pick<PreToolUseInput, 'toolName' | 'input' | 'workspaceRootPath' | 'workingDirectory'> & { sessionId?: string },
): MediaInputContext | undefined {
  const mediaTool = MEDIA_TOOL_NAME.exec(ctx.toolName)?.[1];
  if (!mediaTool || !ctx.sessionId) return undefined;
  let info: SessionInfo | null | undefined;
  try {
    info = getSessionScopedToolCallbacks(ctx.sessionId)?.getSessionInfoFn?.(ctx.sessionId);
  } catch { /* fall back to the config */ }
  const workingDirectory = info ? info.workingDirectory : ctx.workingDirectory;
  const dataFolderPath = getSessionDataPath(ctx.workspaceRootPath, ctx.sessionId);
  const selection = info ? sanitizeMediaSelection(info.mediaSelection) : undefined;
  let resolvedModel: ResolvedMediaModel | undefined;
  if (info) {
    try {
      const role = mediaRole(mediaTool, ctx.input) as MediaRole;
      const found = resolveMediaConnection(role, info.llmConnection, requestedModel(ctx.input), selection);
      resolvedModel = { connection: found.connection.slug, model: found.model.id, ...(found.chosenInChat && { chosenInChat: true }) };
    } catch { /* execution will fail the same way: fall back */ }
  }
  return {
    dataFolderPath,
    allowedDirs: mediaInputAllowedDirs(ctx.workspaceRootPath, ctx.sessionId, workingDirectory),
    baseDir: workingDirectory || join(dataFolderPath, 'media'),
    ...(selection && { selection }),
    ...(resolvedModel && { resolvedModel }),
  };
}

/**
 * Make an agent-supplied string safe to show on one line: control characters, line/paragraph
 * separators and bidi overrides become visible escapes so they cannot fake or hide prompt lines.
 */
function displaySafe(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** JSON with object keys sorted at every level, so equal options serialise equally. */
export function canonicalJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const normalise = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return typeof v === 'bigint' ? v.toString() : v;
    if (seen.has(v)) return '[circular]';
    seen.add(v);
    if (Array.isArray(v)) return v.map(item => normalise(item) ?? null);
    // No prototype: a `__proto__` key is kept as data, as JSON.stringify and object spread send it.
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(v).sort()) {
      const item = normalise((v as Record<string, unknown>)[key]);
      if (item !== undefined) out[key] = item;
    }
    return out;
  };
  return JSON.stringify(normalise(value)) ?? 'null';
}

function mediaOptions(input: Record<string, unknown>): Record<string, unknown> {
  const options = input.options;
  return options && typeof options === 'object' && !Array.isArray(options) ? options as Record<string, unknown> : {};
}

function requestedModel(input: Record<string, unknown>): string | undefined {
  return typeof input.model === 'string' && input.model.trim() ? input.model.trim() : undefined;
}

/** The media role a call runs under (service.ts: an image makes generate_video image→video). */
function mediaRole(mediaTool: string, input: Record<string, unknown>): string {
  if (mediaTool === 'generate_image') return 'image';
  if (mediaTool === 'edit_image') return 'image-edit';
  // Same test as runGenerateVideo (`req.image ?`): a whitespace-only image still means "last".
  return typeof input.image === 'string' && input.image !== '' ? 'image-to-video' : 'text-to-video';
}

/**
 * The model the call will use and how to show it. With a resolved model (live session): its
 * connection and id. Otherwise as resolveMediaConnection would start: the chat's media picker
 * choice for the role wins over the requested model; else the requested model, or the default.
 */
function effectiveMediaModel(mediaTool: string, input: Record<string, unknown>, mediaInput: MediaInputContext | undefined): {
  scope: Record<string, unknown>; label: string;
} {
  const requested = requestedModel(input);
  const resolved = mediaInput?.resolvedModel;
  if (resolved) {
    const ignored = resolved.chosenInChat && requested && requested !== resolved.model ? `; requested ${requested} ignored` : '';
    const how = resolved.chosenInChat ? ` (picked in this chat${ignored})` : requested ? '' : ' (default for this session)';
    return { scope: { connection: resolved.connection, model: resolved.model }, label: `${resolved.model} on ${resolved.connection}${how}` };
  }
  const choice = mediaInput?.selection?.[mediaRole(mediaTool, input)];
  if (choice && typeof choice.model === 'string' && choice.model && typeof choice.connection === 'string' && choice.connection) {
    const ignored = requested && requested !== choice.model ? `; requested ${requested} ignored` : '';
    return {
      scope: { connection: choice.connection, model: choice.model },
      label: `${choice.model} on ${choice.connection} (picked in this chat${ignored})`,
    };
  }
  return { scope: { requested: requested ?? null }, label: requested ?? 'default' };
}

/** The input image as the tool will resolve it (never reads the file's content), and which allowed root holds it. */
function resolveMediaImage(raw: unknown, mediaInput: MediaInputContext | undefined): { text: string; root: MediaInputRootClass | null } {
  const given = typeof raw === 'string' ? raw.trim() : '';
  const isLast = !given || given === 'last';
  let path = given;
  if (isLast) {
    if (!mediaInput) return { text: 'the most recent generated image', root: null };
    path = new MediaStore(mediaInput.dataFolderPath).lastImage()?.path ?? '';
    if (!path) return { text: 'the most recent generated image (none yet: will be rejected)', root: null };
  }
  if (!mediaInput) return { text: displaySafe(path), root: null };
  try {
    const { path: real, rootIndex } = resolveMediaInputPathDetailed(path, mediaInput);
    return {
      text: `${displaySafe(real)}${isLast ? ' (most recent generated image)' : ''}`,
      root: MEDIA_INPUT_ROOT_CLASSES[rootIndex] ?? null,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('. ')[0] : undefined;
    return { text: `${displaySafe(path)} (will be rejected: ${displaySafe(reason || 'invalid path')})`, root: null };
  }
}

function usesInputImage(mediaTool: string, input: Record<string, unknown>): boolean {
  const role = mediaRole(mediaTool, input);
  return role === 'image-edit' || role === 'image-to-video';
}

function mediaRememberKey(
  mediaTool: string,
  input: Record<string, unknown>,
  mediaInput: MediaInputContext | undefined,
  imageRoot: MediaInputRootClass | null | undefined,
): string {
  const scope: Record<string, unknown> = {
    model: effectiveMediaModel(mediaTool, input, mediaInput).scope,
    options: mediaOptions(input),
  };
  if (usesInputImage(mediaTool, input)) {
    scope.imageRoot = imageRoot ?? null;
    // Without a context the root is unknown: key on the exact image instead (fail safe, stricter).
    if (!mediaInput) scope.image = typeof input.image === 'string' ? input.image : null;
  }
  if (mediaTool === 'generate_video') scope.withImage = mediaRole(mediaTool, input) === 'image-to-video';
  return `media:${mediaTool}:${createHash('sha256').update(canonicalJson(scope)).digest('hex')}`;
}

/**
 * "Always allow" key for a media call: the tool plus a SHA-256 of
 * - the effective model and connection (resolved as execution does; see effectiveMediaModel),
 * - the canonical options,
 * - for calls with an input image, which allowed root holds it (`session` or `workingDirectory`,
 *   null when it will be rejected): approving an edit of a generated image never approves
 *   uploading a file from the working directory, and the reverse. Without a MediaInputContext the
 *   root can't be known, so the exact image argument is keyed instead,
 * - for generate_video, whether an image is animated.
 * Any change of model, connection or a cost-driving option (`n`, `size`, `duration`, …) re-prompts;
 * identical calls are auto-allowed. The prompt text and the exact image path are not part of it:
 * they do not change the price, and the image is checked against the allowed folders on every call.
 */
export function getMediaRememberKey(mediaTool: string, input: Record<string, unknown>, mediaInput?: MediaInputContext): string {
  const imageRoot = usesInputImage(mediaTool, input) ? resolveMediaImage(input.image, mediaInput).root : null;
  return mediaRememberKey(mediaTool, input, mediaInput, imageRoot);
}

/** The prompt for a media call (Ask, and Guarded escalations): what is sent where, with which model and options. */
export function describeMediaCall(
  mediaTool: string,
  input: Record<string, unknown>,
  mediaInput?: MediaInputContext,
): { description: string; details: string; rememberKey: string } {
  const action = mediaTool === 'generate_image' ? 'Generate an image'
    : mediaTool === 'edit_image' ? 'Edit an image' : 'Generate a video';
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const model = displaySafe(effectiveMediaModel(mediaTool, input, mediaInput).label);
  const rawOptions = mediaOptions(input);
  let options = displaySafe(canonicalJson(rawOptions));
  try {
    assertMediaOptionsAllowed(rawOptions);
  } catch (error) {
    options += ` (will be rejected: ${displaySafe(error instanceof Error ? error.message.split('. ')[0] ?? '' : '')})`;
  }
  const image = usesInputImage(mediaTool, input) ? resolveMediaImage(input.image, mediaInput) : undefined;

  // One line (the prompt card's description does not wrap lines); the details keep longer values.
  const parts = [
    action,
    ...(image ? [`image: ${truncate(image.text, 240)}`] : []),
    `model: ${truncate(model, 160)}`,
    `options: ${truncate(options, 240)}`,
  ];
  const description = `${parts.join(' · ')} — ${truncate(displaySafe(prompt), 160)}`;
  // Every agent-supplied value is escaped, the prompt too, so nothing can add or fake a line.
  const details = [
    ...(image ? [`Image: ${truncate(image.text, 1000)}`] : []),
    `Model: ${truncate(model, 300)}`,
    `Options: ${truncate(options, 2000)}`,
    `Prompt: ${truncate(displaySafe(prompt), 500)}`,
  ].join('\n');
  return { description, details, rememberKey: mediaRememberKey(mediaTool, input, mediaInput, image?.root) };
}

/**
 * Determine if user approval is needed in 'ask' mode.
 *
 * Returns prompt info if user should be asked, null if auto-allowed.
 * This is the single source of truth for ask-mode decisions across all agents.
 * `shouldAllowToolInMode()` always returns `{allowed: true}` in ask mode, so
 * the prompt decision lives here rather than being inferred from a permission
 * check.
 */
export function shouldPromptInAskMode(
  toolName: string,
  input: Record<string, unknown>,
  permissionManager: PermissionManagerLike,
  permissionsContext: PermissionsContext,
  plansFolderPath?: string,
  onDebug?: (message: string) => void,
  fileOperation?: FileOperation,
  mediaInput?: MediaInputContext,
  /** update_worker: the worker's current content, for the before/after of the prompt (R12). */
  workerBefore?: WorkerSnapshot | null,
): PromptInfo | null {

  // --- Image/video generation: spends provider credits, so Ask mode asks first ---
  const mediaTool = MEDIA_TOOL_NAME.exec(toolName)?.[1];
  if (mediaTool) {
    const call = describeMediaCall(mediaTool, input, mediaInput);
    if (permissionManager.isCommandWhitelisted(call.rememberKey)) {
      onDebug?.(`Auto-allowing ${mediaTool} (previously approved with the same model and options)`);
      return null;
    }
    return {
      promptType: 'api_mutation',
      description: call.description,
      command: call.details,
      reason: 'Uses credits on your media provider. "Always allow" covers only calls with the same model and options.',
      remember: { kind: 'command', key: call.rememberKey },
    };
  }

  // --- create_project: the folder, details and notes stand for every future session of the project.
  // Always asked in Ask mode, showing that content, with no "always allow".
  if (toolName === CREATE_PROJECT_TOOL) {
    const call = describeCreateProjectForPrompt(input);
    return { promptType: 'api_mutation', description: call.description, command: call.command, reason: call.reason };
  }

  // --- Team workers (R12): the instructions persist and run on every later task, so creating a worker
  // or changing what one is told or may do is always asked in Ask mode, showing that content, with no
  // "always allow". Starting a task, archiving and reviewing can't exceed the member's own power
  // (the server clamps mode and sources at every start), so they don't prompt. Not part of the team
  // escalation block below: delegate_to_worker never takes a looser mode than the member's.
  if (toolName === CREATE_WORKER_TOOL) {
    const call = describeCreateWorkerForPrompt(input);
    return { promptType: 'api_mutation', description: call.description, command: call.command, reason: call.reason };
  }
  if (toolName === UPDATE_WORKER_TOOL) {
    if (!isSubstantiveWorkerUpdate(input)) return null;
    const call = describeUpdateWorkerForPrompt(input, workerBefore);
    return { promptType: 'api_mutation', description: call.description, command: call.command, reason: call.reason };
  }
  if (/^mcp__session__(delegate_to_worker|archive_worker|review_worker_task)$/.test(toolName)) return null;

  // --- Agent Teams: starting a team with a looser permission mode than Ask needs approval ---
  const teamTool = /^mcp__session__(assign_team|delegate_to_member|handover_to_team)$/.exec(toolName)?.[1];
  if (teamTool) {
    // Normalise once, with the same parser startDelegation uses, so aliases, casing and
    // whitespace ("execute", "Allow-All", " allow-all", "GUARDED") can't skip the prompt (#12).
    // The remember key uses the internal mode key, never the raw spelling.
    const requested = typeof input.permissionMode === 'string' ? parsePermissionMode(input.permissionMode) : null;
    if (!requested || PERMISSION_MODE_ORDER.indexOf(requested) <= PERMISSION_MODE_ORDER.indexOf('ask')) return null;
    const rememberKey = `teams:escalate:${requested}`;
    if (permissionManager.isCommandWhitelisted(rememberKey)) {
      onDebug?.(`Auto-allowing ${teamTool} in ${requested} (previously approved)`);
      return null;
    }
    const who = typeof input.team === 'string' ? `the ${input.team} team`
      : typeof input.member === 'string' ? input.member : 'the team';
    const modeName = requested === 'allow-all' ? 'Execute' : 'Guarded';
    const task = typeof input.task === 'string' ? input.task : '';
    return {
      promptType: 'api_mutation',
      description: `Start ${who} in ${modeName} mode: ${(typeof input.title === 'string' && input.title) || task.slice(0, 160)}`,
      command: task.slice(0, 500),
      reason: `${modeName} lets it run tools without asking you`,
      remember: { kind: 'command', key: rememberKey },
    };
  }

  // --- File writes ---
  if (FILE_WRITE_TOOLS.has(toolName)) {
    const filePath = (input.file_path as string) || (input.notebook_path as string) || 'unknown';
    // "Always Allow" covers writes into the same folder, never other paths (~/.ssh, ~/.zshrc).
    // A delete or the source of a move has no key: a remembered write never covers it, and
    // it is asked about every time, like `rm`/`mv` (DANGEROUS_COMMANDS).
    const rememberKey = filePath !== 'unknown' && !removesFile(fileOperation) ? getFileWriteRememberKey(filePath) : null;
    if (rememberKey && permissionManager.isCommandWhitelisted(rememberKey)) {
      onDebug?.(`Auto-allowing "${toolName}" to "${filePath}" (folder previously approved)`);
      return null;
    }
    // Honor the workspace allowedWritePaths allowlist here too. Explore mode already
    // auto-allows these paths, so re-prompting for them in Ask mode only pushed
    // automations to Allow-All (OSS #1065). Writes outside the allowlist still prompt.
    if (filePath !== 'unknown') {
      const { allowedWritePaths } = permissionsConfigCache.getMergedConfig(permissionsContext);
      if (allowedWritePaths.length > 0 && matchesAllowedWritePath(filePath, allowedWritePaths)) {
        onDebug?.(`Auto-allowing "${toolName}" to "${filePath}" via allowedWritePaths`);
        return null;
      }
    }
    return {
      promptType: 'file_write',
      description: describeFileOperation(filePath, fileOperation) ?? `${toolName}: ${filePath}`,
      command: filePath,
      remember: rememberKey ? { kind: 'command', key: rememberKey } : undefined,
    };
  }

  // --- Monitor: runs its `command` in a shell as Bash does (a WebSocket watch only reads) ---
  if (toolName === 'Monitor') {
    if (input.command === undefined) return null;
    return shouldPromptInAskMode('Bash', { command: input.command }, permissionManager, permissionsContext, plansFolderPath, onDebug);
  }

  // --- Bash commands ---
  if (toolName === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    const baseCommand = permissionManager.getBaseCommand(command);

    const adminPrompt = classifyAdminApproval(command);
    if (adminPrompt) {
      return adminPrompt;
    }

    // Auto-allow read-only commands using full AST-based validation
    // (same pipeline as Explore mode — catches redirects, substitutions, pipes to write commands)
    const mergedConfig = permissionsConfigCache.getMergedConfig(permissionsContext);
    if (isReadOnlyBashCommandWithConfig(command, mergedConfig)) {
      onDebug?.(`Auto-allowing read-only command: ${baseCommand}`);
      return null;
    }

    // Session whitelist. The key covers exactly this one plain command; chains,
    // wrappers and dangerous commands have no key (permission-remember.ts).
    const rememberKey = getBashRememberKey(command);
    if (rememberKey && permissionManager.isCommandWhitelisted(rememberKey)) {
      onDebug?.(`Auto-allowing "${rememberKey}" (previously approved)`);
      return null;
    }

    // Domain whitelist for a single plain curl/wget call: every host it contacts must be approved.
    const hosts = getNetworkCommandHosts(command);
    if (hosts && hosts.length > 0 && hosts.every(host => permissionManager.isDomainWhitelisted(host))) {
      onDebug?.(`Auto-allowing ${baseCommand} to ${hosts.join(', ')} (domains whitelisted)`);
      return null;
    }

    const remember: PermissionRemember | undefined = hosts && hosts.length > 0
      ? { kind: 'domains', domains: hosts }
      : rememberKey ? { kind: 'command', key: rememberKey } : undefined;
    return {
      promptType: 'bash',
      description: `Execute: ${command}`,
      command,
      remember,
    };
  }

  // --- MCP mutations ---
  if (toolName.startsWith('mcp__')) {
    // Freestanding policy: blocked-in-safe-mode = mutation (shared with the Pages action bridge)
    // Same read-only rules as Explore mode (default verbs + workspace/source patterns): a tool
    // Explore runs silently must not prompt in Ask.
    const policy = evaluateMcpToolPolicy(toolName, input, { plansFolderPath, permissionsContext });
    if (policy.decision === 'allow') {
      // Read-only MCP tool — no prompt needed
      return null;
    }
    // It's a mutation — check session whitelist
    if (permissionManager.isCommandWhitelisted(toolName)) {
      onDebug?.(`Auto-allowing "${toolName}" (previously approved)`);
      return null;
    }
    return {
      promptType: 'mcp_mutation',
      description: policy.description,
      command: toolName,
      remember: { kind: 'command', key: toolName },
    };
  }

  // --- API mutations ---
  if (toolName.startsWith('api_')) {
    const method = ((input?.method as string) || 'GET').toUpperCase();
    const path = input?.path as string | undefined;

    // Freestanding policy: GET / allowlisted endpoints (shared with the Pages action bridge)
    const policy = evaluateApiEndpointPolicy(method, path, permissionsContext);
    if (policy.decision === 'allow') {
      if (policy.reason === 'endpoint-allowlisted') {
        onDebug?.(`Auto-allowing API "${method} ${path || ''}" (whitelisted in permissions.json)`);
      }
      return null;
    }

    const apiDescription = policy.description;

    // Check session whitelist
    if (permissionManager.isCommandWhitelisted(apiDescription)) {
      onDebug?.(`Auto-allowing API "${apiDescription}" (previously approved)`);
      return null;
    }

    return {
      promptType: 'api_mutation',
      description: `API: ${apiDescription}`,
      command: apiDescription,
      remember: { kind: 'command', key: apiDescription },
    };
  }

  return null;
}
