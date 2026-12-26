/**
 * Project Types
 *
 * Projects are workspace-scoped collections that group sessions, working directory,
 * and shared assets/context for a body of work. Modeled after Codex/Cowork Projects.
 *
 * File structure:
 * {workspaceRootPath}/projects/{projectSlug}/
 *   ├── config.json   - Project settings
 *   └── assets/       - Uploaded files (PDFs, images, text)
 */

/**
 * One Kanban column in a project's custom board layout.
 *
 * When a project defines `kanbanColumns`, that array is the *full ordered set*
 * of board columns for the single-project view. Each column carries a stable
 * `id` (reused as the persisted `kanbanColumn` placement value on sessions) and
 * a user-authored `name` (not translated, like the project name itself).
 */
export interface KanbanColumnDef {
  /** Stable slug, generated once and never reused after delete. The built-in seed reuses 'todo' | 'in-progress' | 'done' so existing placement survives the first customization. */
  id: string;
  /** User-facing label, shown verbatim (no i18n — user-authored). */
  name: string;
  /** Status auto-applied when a card is dropped here (per-project; replaces the global drop-status atom in project views). */
  dropStatusId?: string;
  /** Optional header accent (hex, e.g. "#6366f1"). */
  color?: string;
}

/**
 * Main project configuration (stored in config.json)
 */
export interface ProjectConfig {
  id: string;
  slug: string;
  name: string;
  /** Short description shown in lists/detail header */
  description?: string;
  /** Absolute path bound to this project; new sessions inherit it when not overridden */
  workingDirectory?: string;
  /** Free-form text injected into the system prompt as project context */
  details?: string;
  /** Optional color theme ID for project-branded UI */
  colorTheme?: string;
  /** Optional accent color (hex, e.g. "#6366f1") shown on bound sessions in the SessionList */
  color?: string;
  createdAt: number;
  updatedAt: number;
  /** Set when project is archived (hidden from sidebar but kept on disk) */
  archivedAt?: number;
  /** Per-project Kanban columns. Absent → the board uses the default 3 columns. */
  kanbanColumns?: KanbanColumnDef[];
  /** How the project space works. Absent → 'standard' (all optional so older configs stay valid). */
  mode?: ProjectMode;
  /**
   * Orchestration mode: id of the project's single main chat. Set by the server when the
   * project enters orchestration mode; kept (harmless) if the project switches back.
   */
  orchestratorSessionId?: string;
  /** Orchestration tuning. Every field is optional; defaults live in code. */
  orchestration?: ProjectOrchestrationSettings;
}

/** Workspace-scoped link choices returned by the project links RPCs. */
export interface ProjectLinkState {
  projectId: string;
  canManage: boolean;
  projects: Array<{ projectId: string; name: string; linked: boolean; canManage: boolean }>;
}

/**
 * - 'standard': the project space lists all of its sessions.
 * - 'orchestration': the project space shows one orchestrator chat; team and member
 *   sessions it spawns open on demand (Mapped view) and are not listed.
 */
export type ProjectMode = 'standard' | 'orchestration';

/**
 * Options for `projects:replaceOrchestrator` (issue #192). With `llmConnection` set this is
 * "Switch provider…": the new orchestrator runs on the chosen connection / model / thinking level.
 * Without it this is "Start fresh orchestrator": the new chat inherits the previous orchestrator's
 * connection, model and thinking level (not the workspace default). `handoff` asks the server to
 * put a short, data-only handoff note (STATE.md/MEMORY.md pointer plus the last few turns) into
 * the new chat. Untrusted input: the server validates every field.
 */
export interface ReplaceOrchestratorOptions {
  llmConnection?: string;
  model?: string;
  thinkingLevel?: import('../agent/thinking-levels.ts').ThinkingLevel;
  handoff?: boolean;
}

/** What `projects:replaceOrchestrator` returns: the updated project, plus messaging channels that could not follow the switch. */
export type ReplaceOrchestratorResult = ProjectConfig & {
  /**
   * Platforms (e.g. 'telegram', 'whatsapp', 'lark') with a channel that was bound to the old orchestrator but
   * could not be moved to the new one. The old chat keeps no binding either way, so the user must bind these
   * channels again. Absent or empty when nothing needs attention.
   */
  unmovedMessagingPlatforms?: string[];
};

export interface ProjectOrchestrationSettings {
  /** Auto-compaction window (tokens) for the orchestrator session. Default: ORCHESTRATOR_DEFAULT_COMPACT_WINDOW. */
  compactWindow?: number;
  /** Max characters of a team/member report delivered to the orchestrator. Default: ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS. */
  reportMaxChars?: number;
}

/** Defaults for orchestration projects (see docs/design/project-orchestration.md §7). */
export const ORCHESTRATOR_DEFAULT_COMPACT_WINDOW = 160_000;
export const ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS = 1_500;
/** Mapped view: a team node with no activity for this long drops out of the view (view-only). */
export const MAPPED_VIEW_TEAM_IDLE_HIDE_MS = 24 * 60 * 60 * 1000;

/**
 * Project asset (resolved at read time from the assets folder)
 */
export interface ProjectAsset {
  filename: string;
  sizeBytes: number;
  mimeType: string;
  uploadedAt: number;
  /** Absolute path on disk; resolved at read time, never persisted in config */
  absolutePath: string;
}

/**
 * Project creation input (without auto-generated fields)
 */
export interface CreateProjectInput {
  name: string;
  description?: string;
  workingDirectory?: string;
  details?: string;
  colorTheme?: string;
  color?: string;
}

/**
 * Fully loaded project (config + folder paths)
 */
export interface LoadedProject {
  config: ProjectConfig;
  /** Absolute path to project folder */
  folderPath: string;
  /** Absolute path to project assets folder */
  assetsPath: string;
  /** Absolute path to workspace folder */
  workspaceRootPath: string;
  /** Workspace this project belongs to (derived from basename of workspaceRootPath) */
  workspaceId: string;
}

/**
 * Project context shape used for system-prompt injection.
 * Decoupled from ProjectConfig so prompt builders can be tested in isolation.
 */
export interface ProjectPromptContext {
  name: string;
  description?: string;
  details?: string;
  assetsPath: string;
  /** Lightweight manifest of reference files (newest-first); bodies are read on-demand. */
  assets: { filename: string; mimeType: string; sizeBytes: number }[];
  /** Absolute path to MEMORY.md, so the agent knows where to persist learnings. */
  memoryPath: string;
  /** MEMORY.md content, already capped by loadProjectMemory. */
  memoryContent?: string;
}
