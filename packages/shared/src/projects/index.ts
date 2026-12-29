/**
 * Projects Module
 *
 * Public exports for project management.
 */

export type {
  ProjectConfig,
  ProjectLinkState,
  ProjectAsset,
  CreateProjectInput,
  LoadedProject,
  ProjectPromptContext,
  ProjectMode,
  ProjectOrchestrationSettings,
  ReplaceOrchestratorOptions,
  ReplaceOrchestratorResult,
} from './types.ts';

export {
  ORCHESTRATOR_DEFAULT_COMPACT_WINDOW,
  ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS,
  MAPPED_VIEW_TEAM_IDLE_HIDE_MS,
} from './types.ts';

export {
  validateProjectPatch,
  validateOrchestrationSettings,
  isProjectMode,
  clampOrchestrationValue,
  ProjectPatchError,
  PROJECT_MODES,
  ORCHESTRATION_COMPACT_WINDOW_RANGE,
  ORCHESTRATION_REPORT_MAX_CHARS_RANGE,
} from './validation.ts';
export type { ProjectPatch } from './validation.ts';

export {
  validateProjectWorkingDirectory,
  createValidatedWorkingDirectory,
  expandWorkingDirectoryInput,
  WorkingDirectoryError,
  MAX_CREATED_LEVELS,
} from './working-directory.ts';
export type { WorkingDirectoryContext, ValidatedWorkingDirectory } from './working-directory.ts';

export {
  isOrchestratorSession,
  AUTO_COMPACT_WINDOW_MIN,
  AUTO_COMPACT_WINDOW_MAX,
  resolveAutoCompactWindow,
  resolveReportMaxChars,
  shouldQueueCodexCompact,
  decideCodexCompact,
  CODEX_COMPACT_MAX_FUTILE,
} from './orchestration-role.ts';
export type { CodexCompactInput } from './orchestration-role.ts';

export {
  ORCHESTRATOR_NAME_SEPARATOR,
  ORCHESTRATOR_NAME_SUFFIX,
  orchestratorSessionName,
  fixedOrchestratorName,
  orchestratorDisplayName,
  legacyOrchestratorSessionName,
  isReplaceableOrchestratorName,
} from './orchestrator-name.ts';

export {
  STATE_FILENAME,
  PROJECT_STATE_MAX_CHARS,
  PROJECT_STATE_MAX_READ_BYTES,
  ProjectStateError,
  getProjectStatePath,
  normalizeProjectState,
  readProjectState,
  loadProjectState,
  writeProjectState,
} from './state.ts';
export type { WriteProjectStateResult, ProjectStateRead } from './state.ts';

export { readTextNoFollow, appendTextNoFollow, UnsafeFileError, MEMORY_MAX_READ_BYTES } from './safe-file.ts';
export type { SafeTextRead } from './safe-file.ts';

export { isProjectScoped } from './visibility.ts';
export type { ProjectScopedSessionLike } from './visibility.ts';

export { readProjectLinkGraph, setProjectLinkGraph, removeProjectFromLinkGraph } from './link-graph.ts';
export type { ProjectLink } from './link-graph.ts';
export { readProjectLinkInbox, writeProjectLinkInbox } from './link-inbox.ts';
export type { ProjectLinkMessage } from './link-inbox.ts';

export {
  // Path utilities
  ensureProjectsDir,
  ensureProjectAssetsDir,
  getWorkspaceProjectsPath,
  getProjectPath,
  isValidProjectSlug,
  getProjectAssetsPath,
  getProjectMemoryPath,
  MEMORY_FILENAME,
  // Config operations
  loadProjectConfig,
  saveProjectConfig,
  // Memory operations
  loadProjectMemory,
  appendProjectMemoryEntry,
  // Load operations
  loadProject,
  loadProjectById,
  loadWorkspaceProjects,
  // Create/update/delete
  generateProjectSlug,
  createProject,
  updateProject,
  deleteProject,
  projectExists,
  // Asset operations
  listProjectAssets,
  uploadProjectAsset,
  deleteProjectAsset,
  sanitizeAssetFilename,
} from './storage.ts';

export type { UploadProjectAssetInput } from './storage.ts';

export * from "./coordination-contract.ts";
export { CoordinationRunStore, type CoordinationHost } from './coordination-run-store.ts';
export { CoordinationRecords } from './coordination-records.ts';
export type { IsolatedReplyAdapter } from './coordination-scheduler.ts';
