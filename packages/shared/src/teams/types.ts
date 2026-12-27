/**
 * Agent Teams — shared types (contract between storage, server RPCs, runtime and UI).
 *
 * A team is a set of agent profiles (one lead + members) stored per workspace:
 *
 *   {workspaceRoot}/teams/{teamSlug}/TEAM.md
 *     ---
 *     name: Cyber Security
 *     description: Offensive and defensive security assessments
 *     icon: 🛡️
 *     lead: security-lead            # profile id of the lead
 *     ---
 *     (body = team charter: mission, how the team works, hand-off norms)
 *
 *   {workspaceRoot}/teams/{teamSlug}/profiles/{profileId}.md
 *     ---
 *     name: Security Lead            # display name
 *     role: Team lead — plans assessments and assigns work
 *     description: One line on the profile's expertise (shown on cards, used for delegation)
 *     icon: 🧭                       # optional emoji
 *     llmConnection: claude-max      # optional; slug of an existing LLM connection
 *     model: claude-opus-5-5         # optional; model id on that connection
 *     thinkingLevel: high            # optional
 *     sources: [github, linear]      # optional; workspace source slugs to enable
 *     skills: [threat-model]         # optional; skill slugs to read before relevant work
 *     ---
 *     (body = the profile's instructions)
 *
 * Sessions act as a profile via `SessionTeamBinding`. A session bound to a team's lead is a
 * "team session"; a session with no binding is a "chief" session that can assign work to teams.
 */
import type { ThinkingLevel } from '../agent/thinking-levels.ts';
import type { PermissionMode } from '../agent/mode-types.ts';

export interface TeamProfile {
  /** File stem under profiles/ (kebab-case, unique in the team). */
  id: string;
  name: string;
  role: string;
  description?: string;
  icon?: string;
  llmConnection?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  sources: string[];
  skills: string[];
  /** Markdown body of the profile file. */
  instructions: string;
  /** Absolute path of the profile file. */
  path: string;
}

/**
 * A team message a client can translate: a stable `code` plus the values the sentence mentions.
 * The English text always travels with it (`TeamStorageError.message`, `AgentTeam.issues`), so
 * a client that doesn't know the code just shows that.
 */
export interface TeamMessageInfo {
  code: string;
  params?: Record<string, string | number>;
}

/** Result of a team or profile mutation RPC. `errorCode`/`errorParams` are `TeamMessageInfo` of `error`. */
export interface TeamMutationResult {
  success: boolean;
  error?: string;
  errorCode?: string;
  errorParams?: Record<string, string | number>;
}

export interface AgentTeam {
  /** Folder name under teams/ (kebab-case). */
  slug: string;
  name: string;
  description: string;
  icon?: string;
  /** Profile id of the lead. */
  lead: string;
  /** Markdown body of TEAM.md. */
  charter: string;
  /** Lead first, then members in file-name order. */
  profiles: TeamProfile[];
  /** Absolute path of the team folder. */
  path: string;
  /** Problems found while loading (missing lead, unknown connection, bad frontmatter...). English text. */
  issues?: string[];
  /**
   * Stable code + parameters for each entry of `issues` (same index; `null` = no code, show the English
   * text). Lets a client translate the message (`teams.messages.<code>`); see `TeamMessageInfo`.
   */
  issueCodes?: Array<TeamMessageInfo | null>;
  /**
   * TEAM.md `workers:` block (team workers, docs/design/team-workers.md). Absent = workers off.
   * An unparseable block loads as `{ ...DEFAULTS, enabled: false }` with an issue (fail closed).
   */
  workers?: TeamWorkersConfig;
}

// ============================================================
// Team workers (docs/design/team-workers.md)
// ============================================================

/**
 * Which model worker tasks run on.
 * - auto: the runtime picks, per task, a model on the member's own connection whose tier is
 *   strictly below the member's live model (see config/model-tiers.ts), or refuses.
 * - assigned: exactly this connection + model, for every worker of the team. Refused for a member
 *   whose model is not strictly above it in tier.
 * TEAM.md: `model: auto` or `model: { connection: <slug>, model: <id> }`. Default auto.
 */
export type TeamWorkersModel =
  | { mode: 'auto' }
  | { mode: 'assigned'; connection: string; model: string };

/** TEAM.md `workers:` block, parsed and clamped. */
export interface TeamWorkersConfig {
  enabled: boolean;
  model: TeamWorkersModel;
  /** Highest mode any worker of this team may run in (default 'guarded'); also capped by the member's live mode. */
  maxPermissionMode: PermissionMode;
  /** Active workers per member (default 5, ceiling 20). */
  maxPerMember: number;
  /** Running worker tasks per member, across all of its sessions (default 3, ceiling 8). */
  maxConcurrentPerMember: number;
  /** Running worker tasks per team (default 8, ceiling 16). */
  maxConcurrentPerTeam: number;
}

/** What a worker is told to return (the mandatory field of its worker-result block). */
export type WorkerReturnKind = 'data' | 'diff' | 'pass_fail';

export interface WorkerChange {
  /** ISO timestamp. */
  at: string;
  by: 'owner' | 'user';
  note: string;
  /** Session that made the change (owner changes only). */
  sessionId?: string;
}

/**
 * teams/{team}/workers/{memberId}/{workerId}.md — a member-owned worker profile.
 * No model field: the model comes from the team's `workers.model` at every start.
 */
export interface TeamWorker {
  /** File stem (kebab-case, unique per member). */
  id: string;
  /** Owning member profile id; must equal the folder name. */
  owner: string;
  name: string;
  status: 'active' | 'archived';
  /** ≤ 500 chars. */
  scope: string;
  /** Requested mode ceiling; always clamped at start (member live mode, team maxPermissionMode). Default 'ask'. */
  permissionMode: PermissionMode;
  /** Subset of the owner's profile sources. */
  sources: string[];
  returns: WorkerReturnKind;
  /** ISO timestamp. */
  createdAt: string;
  /** Newest last, at most 20 entries. */
  changes: WorkerChange[];
  /** Markdown body: the worker's standing instructions (≤ 8000 chars). */
  instructions: string;
  /** Content hash of the file, for optimistic concurrency on edits. */
  revision: string;
  /** Absolute path of the file. */
  path: string;
}

/** Per-worker usage, in teams/{team}/workers/{memberId}/.stats.json (server is the only writer). */
export interface WorkerStats {
  useCount: number;
  /** Epoch ms of the last task start. */
  lastUsedAt?: number;
  /** Model the last task ran on (auto mode resolves per task). */
  lastModel?: { connection: string; model: string };
  outcomes: { pass: number; fail: number; partial: number; unstructured: number };
  verdicts: { accepted: number; reworked: number; discarded: number };
  /** Lifetime known spend. */
  costUsd: number;
  /** Tasks whose backend reported no price. */
  costUnknownTasks: number;
}

/** Parsed worker-result block (no payload; payload goes into the report text). */
export interface WorkerResultSummary {
  outcome: 'pass' | 'fail' | 'partial' | 'unstructured';
  /** ≤ 300 chars. */
  note?: string;
}

/** Recorded on a worker task's delegation (`SessionDelegation.worker`). */
export interface SessionWorkerInfo {
  teamSlug: string;
  memberId: string;
  workerId: string;
  /** Model the task runs on, resolved at start. */
  connection: string;
  model: string;
  /** Mode the server allowed at start; the session never runs above it unless the user switches it. */
  modeCeiling: PermissionMode;
  /** Sources the server allowed at start; activation outside it is refused. */
  sourceCeiling: string[];
  result?: WorkerResultSummary;
  verdict?: 'accepted' | 'reworked' | 'discarded';
  /** The user switched this session above `modeCeiling` (recorded, not a breach). */
  userRaisedMode?: PermissionMode;
}

/**
 * Tier check between a member's live model and a worker model (config/model-tiers.ts).
 * Shown in settings as a per-member warning and returned by tools as a refusal reason.
 */
export interface WorkerTierCheck {
  ok: boolean;
  memberModel?: { connection: string; model: string; tier?: 'fast' | 'balanced' | 'best' };
  workerModel?: { connection: string; model: string; tier?: 'fast' | 'balanced' | 'best' };
  /** Set when !ok. */
  reason?: 'member-tier-unknown' | 'worker-tier-unknown' | 'not-lower' | 'no-lower-model' | 'model-unavailable';
  /** Plain-language explanation for the UI and the tool error. */
  message?: string;
}

/** For settings: one member's workers, stats and tier status. */
export interface MemberWorkersInfo {
  memberId: string;
  workers: Array<TeamWorker & { stats?: WorkerStats; running: number }>;
  /** Against the member profile's configured model (live sessions may differ). */
  tier: WorkerTierCheck;
}

/** teams:listWorkers result. */
export interface TeamWorkersInfo {
  teamSlug: string;
  config?: TeamWorkersConfig;
  members: MemberWorkersInfo[];
  /** Worker files that failed to load or validate (file name + reason). */
  issues: string[];
  issueCodes?: Array<TeamMessageInfo | null>;
}

/** User edits from settings (never `owner`, `id`, `createdAt`, `changes`). `status` lets the user unarchive. */
export type TeamWorkerUserUpdate = Partial<Pick<TeamWorker, 'name' | 'scope' | 'instructions' | 'permissionMode' | 'sources' | 'returns' | 'status'>>;

/** Editable fields of a profile (UI saves). `id` is fixed once created. */
export type TeamProfileUpdate = Partial<Omit<TeamProfile, 'id' | 'path'>>;

/** Editable fields of a team (UI saves). */
export type AgentTeamUpdate = Partial<Pick<AgentTeam, 'name' | 'description' | 'icon' | 'lead' | 'charter' | 'workers'>>;

/**
 * What a session had before a team's lead settings were applied to it (#39): picking a team applies
 * the lead's connection, model, thinking level and sources; clearing or switching the team puts
 * these back. Present only while a team is bound to a session that hasn't started.
 */
export interface PreTeamSettings {
  llmConnection?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  enabledSourceSlugs?: string[];
}

/** Persisted on a session acting as a team profile. */
export interface SessionTeamBinding {
  teamSlug: string;
  profileId: string;
}

/**
 * Persisted on a session started by another session through the team tools (delegate_to_member,
 * assign_team, handover_to_team). The parent is `parentSessionId` on the session itself.
 */
export interface SessionDelegation {
  kind: 'member' | 'team' | 'handover' | 'worker';
  /** kind === 'worker' only: the worker task's identity, ceilings and result. */
  worker?: SessionWorkerInfo;
  /** Short title of the assignment (shown in the activity strip). */
  title: string;
  /** The task text the session was given. */
  task: string;
  /**
   * running   — working on it (or waiting for its parent's reply and then working again)
   * delivered — finished a turn; its result was sent to the parent
   * failed    — ended with an error, timed out, or vanished (server restart, deleted) without a result
   * stopped   — stopped by the user or the parent
   */
  status: 'running' | 'delivered' | 'failed' | 'stopped';
  startedAt: number;
  updatedAt: number;
  /** Short result or failure summary (first part of the final reply, or the error). */
  summary?: string;
  /**
   * The last turn ended while background agents/workflows it launched were still running: the
   * result comes with the turn their completion starts. Status stays `running`; the watchdog
   * leaves the session alone while that work runs.
   */
  backgroundWorkPending?: boolean;
  /** A delegated turn ended while its own children were working, or awaits manual continuation
   * after one of their reports was held by the automatic wake limit. */
  childReportWait?: 'children' | 'manual';
  /** Opaque matching marker for a wait and the children observed at its boundary. */
  childReportWaitToken?: string;
  parentReportWaitToken?: string;
  /**
   * The outcome (status/summary) is recorded but the report to the parent is not handed over yet.
   * Persisted before the parent's message is admitted and cleared after, so a report a crash
   * interrupted is re-sent at startup (exactly once).
   */
  reportPending?: boolean;
  /**
   * Its report is recorded on the parent without starting a turn, for this reason: it was stopped
   * because the work it was part of was stopped or handed over (a cascade). Persisted with the stop,
   * so a report re-sent after a restart is held back exactly like at runtime.
   */
  deferReport?: string;
  /**
   * Set with `delivered` when this session handed its work over to another team (handover_to_team):
   * the team's name. Reports reaching it then are recorded without a turn, so it never sends a
   * second report to its own parent. Cleared when it runs again.
   */
  handedOverTo?: string;
  /**
   * How deep this delegation sits: a session a top-level (user-driven) session delegated to is 1,
   * what that one delegated to is 2, and so on. Missing on records written before the limit
   * existed: counted from the parent's delegation instead (see SessionManager.delegationDepth).
   */
  depth?: number;
  /**
   * Reports of this delegation admitted to its parent so far (each wakes the parent). Capped at
   * MAX_REPORT_ROUNDS: further reports are recorded without a turn, with a visible notice.
   * Restarts at 0 when the user writes to the parent or to this session (an agent-only loop is what
   * the cap stops). Worker tasks never restart.
   */
  rounds?: number;
  /**
   * handover_to_team only: slugs of the teams this line of handovers has passed through, ending with
   * this session's team. A handover to a team already in it is refused, and so is a longer chain.
   */
  handoverChain?: string[];
}

/** For the creation popup and the editor: what profiles can use. */
export interface TeamSetupInfo {
  connections: Array<{ slug: string; name: string; providerType: string; models: string[]; defaultModel?: string; isDefault?: boolean }>;
  sources: Array<{ slug: string; name: string; type: string }>;
  skills: Array<{ slug: string; name: string; description: string }>;
}
