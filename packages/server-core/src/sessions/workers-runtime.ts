/**
 * Team workers — server runtime (docs/design/team-workers.md; the implementation contract overrides it).
 *
 * A worker is a cheap, member-owned helper. The profile persists as a file; every task is a fresh
 * session whose model comes from the team's Auto/Assigned setting at every start, under a strict
 * tier rule (worker tier < the member's live tier). Authorisation lives here, derived from session
 * state, never from tool arguments:
 *
 *   R1  caller guard (`callerOf`)               R9  path/ownership checks live in workers-storage
 *   R2  mode chain + live lowering              R10 per-member mutex around check + write
 *   R3  source ceiling + activation refusal     R11/R12 the gate (shared/agent/core/pre-tool-use)
 *   R4  tier rule at create and at every start R13 reports are enveloped data (teams-runtime)
 *   R5  isWorkerSession first, no delegation    R14 agent messages to worker sessions refused
 *   R6  depth                                   R15 ceiling audit at turn start and finish
 *   R7  worker callbacks only (registry filter) R8  caps keyed by (workspace, team, member)
 *
 * SessionManager keeps only hook calls; this file owns the logic. State that must survive a restart
 * lives on the session's `delegation` record (kind 'worker'), so the existing watchdog, report
 * delivery and recovery apply unchanged.
 */
import {
  clampPermissionMode,
  PERMISSION_MODE_ORDER,
  parsePermissionMode,
  type PermissionMode,
} from '@craft-agent/shared/agent'
import type { LlmConnection } from '@craft-agent/shared/config'
import type {
  AgentTeam, SessionDelegation, TeamProfile, TeamWorker, TeamWorkersConfig, WorkerReturnKind, WorkerResultSummary, WorkerStats, WorkerTierCheck,
} from '@craft-agent/shared/teams/types'
import {
  checkDuplicate, createWorker, listMemberWorkers, loadWorker, readWorkerStats, resolveWorkerModel, takeWorkerChangeAttempt, updateWorker, updateWorkerStats,
  WORKER_LIMITS, TeamStorageError, type DuplicateDecider, type WorkerPatch,
} from '@craft-agent/shared/teams'
import type { WorkersCapability, WorkerView, WorkersListResult, WorkerTaskStarted } from '@craft-agent/session-tools-core'
import { effectiveProfileId, leadOf, MAX_DELEGATION_DEPTH, safeLabel, summarize, TEAM_REPORT_TRUST_LINE } from './teams-runtime'
import type { ManagedSession } from './SessionManager'

/** Shared budget of a worker report's `data` + `diff` (below MAX_REPORT_CHARS). */
export const MAX_WORKER_REPORT_CHARS = 6000
/** Max length of the one-line `note` of a worker result. */
export const MAX_WORKER_NOTE_CHARS = 300
/** A worker's report wakes its member once; later turns (a user typing into the session) are recorded without a turn. */
export const MAX_WORKER_REPORT_ROUNDS = 1
/** Thinking level of worker sessions: workers are for mechanical work, not reasoning. */
export const WORKER_THINKING_LEVEL = 'low' as const

const SUBSTANTIVE_FIELDS = ['instructions', 'scope', 'permissionMode', 'sources'] as const

// ─── Pure helpers (exported for tests) ────────────────────────────────────────────────────────

export function isWorkerSession(session: Pick<ManagedSession, 'delegation'> | undefined | null): boolean {
  return session?.delegation?.kind === 'worker'
}

const modeIndex = (mode: PermissionMode): number => PERMISSION_MODE_ORDER.indexOf(mode)

/** The lower of two modes (the stricter). */
export function minMode(a: PermissionMode, b: PermissionMode): PermissionMode {
  return modeIndex(a) <= modeIndex(b) ? a : b
}

export interface WorkerModeInput {
  /** The worker file's own ceiling. */
  worker: PermissionMode
  /** `delegate_to_worker`'s optional request: it can only lower. */
  requested?: PermissionMode
  /** TEAM.md `workers.maxPermissionMode`. */
  teamMax: PermissionMode
  /** The member session's live mode. */
  memberLive: PermissionMode
}

/**
 * The mode chain (R2): clamp(min(worker, requested?), min(teamMax, memberLive)). Deliberately not
 * `resolveDelegationPermissionMode`: an Ask-mode member must not be able to escalate a worker.
 */
export function resolveWorkerMode(input: WorkerModeInput): PermissionMode {
  const wanted = input.requested ? minMode(input.worker, input.requested) : input.worker
  return clampPermissionMode(wanted, minMode(input.teamMax, input.memberLive))
}

export type WorkerResultPayload = {
  outcome: 'pass' | 'fail' | 'partial'
  note?: string
  data?: unknown
  diff?: string
  checks?: Array<{ name: string; ok: boolean }>
  /** Which payload fields were cut to fit MAX_WORKER_REPORT_CHARS. */
  truncated?: Array<'data' | 'diff'>
}

export type WorkerResultParse =
  | { ok: true; result: WorkerResultPayload }
  | { ok: false; reason: string }

const RESULT_BLOCK = /```worker-result[ \t]*\r?\n([\s\S]*?)\r?\n?```/g

/**
 * The last `worker-result` block of the final text, JSON-parsed and schema-checked, with every
 * field bounded. Self-reported and untrusted: the caller envelopes whatever it forwards (R13).
 */
export function parseWorkerResult(text: string | undefined): WorkerResultParse {
  if (!text) return { ok: false, reason: 'the worker ended without a message' }
  let last: string | undefined
  for (const match of text.matchAll(RESULT_BLOCK)) last = match[1]
  if (last === undefined) return { ok: false, reason: 'no worker-result block' }
  let raw: unknown
  try {
    raw = JSON.parse(last)
  } catch {
    return { ok: false, reason: 'the worker-result block is not valid JSON' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'the worker-result block is not an object' }
  const o = raw as Record<string, unknown>
  if (o.outcome !== 'pass' && o.outcome !== 'fail' && o.outcome !== 'partial') {
    return { ok: false, reason: 'outcome must be "pass", "fail" or "partial"' }
  }
  if (o.note !== undefined && typeof o.note !== 'string') return { ok: false, reason: 'note must be a string' }
  if (o.diff !== undefined && typeof o.diff !== 'string') return { ok: false, reason: 'diff must be a string' }
  if (o.checks !== undefined && !Array.isArray(o.checks)) return { ok: false, reason: 'checks must be an array' }
  const checks: Array<{ name: string; ok: boolean }> = []
  for (const c of (o.checks as unknown[] | undefined) ?? []) {
    if (!c || typeof c !== 'object' || typeof (c as { name?: unknown }).name !== 'string' || typeof (c as { ok?: unknown }).ok !== 'boolean') {
      return { ok: false, reason: 'each check needs a string name and a boolean ok' }
    }
    if (checks.length < 20) checks.push({ name: (c as { name: string }).name.slice(0, 80), ok: (c as { ok: boolean }).ok })
  }
  const truncated: Array<'data' | 'diff'> = []
  let budget = MAX_WORKER_REPORT_CHARS
  let data: unknown
  if (o.data !== undefined) {
    const asText = typeof o.data === 'string' ? o.data : JSON.stringify(o.data)
    if (asText.length > budget) {
      data = `${asText.slice(0, budget)}…`
      truncated.push('data')
    } else {
      data = o.data
    }
    budget = Math.max(0, budget - Math.min(asText.length, budget))
  }
  let diff: string | undefined
  if (typeof o.diff === 'string') {
    if (o.diff.length > budget) {
      diff = budget > 0 ? `${o.diff.slice(0, budget)}…` : ''
      truncated.push('diff')
    } else {
      diff = o.diff
    }
  }
  return {
    ok: true,
    result: {
      outcome: o.outcome,
      ...(typeof o.note === 'string' && o.note.trim() ? { note: o.note.trim().slice(0, MAX_WORKER_NOTE_CHARS) } : {}),
      ...(data !== undefined ? { data } : {}),
      ...(diff ? { diff } : {}),
      ...(checks.length ? { checks } : {}),
      ...(truncated.length ? { truncated } : {}),
    },
  }
}

export interface WorkerReportFacts {
  workerName: string
  model?: { connection: string; model: string }
  costUsd?: number
  costUnknown?: boolean
}

const costLine = (f: WorkerReportFacts): string =>
  f.costUnknown ? `Task cost: unknown (the backend reported no price${f.costUsd ? `; at least $${f.costUsd.toFixed(4)}` : ''})`
    : typeof f.costUsd === 'number' ? `Task cost: $${f.costUsd.toFixed(4)}` : 'Task cost: unknown'

/** The report text a member receives (it goes into the `<team_report>` envelope, so it is data). */
export function formatWorkerReport(parse: WorkerResultParse, finalText: string | undefined, facts: WorkerReportFacts): string {
  const head = `${costLine(facts)}${facts.model ? ` · model ${facts.model.model}` : ''}`
  if (!parse.ok) {
    const raw = (finalText ?? '').trim().slice(0, MAX_WORKER_REPORT_CHARS)
    return [
      `Worker result: UNSTRUCTURED (${parse.reason}). Nothing in this report was checked: read the output below and verify it by hand.`,
      head,
      '',
      raw || '(no text)',
    ].join('\n')
  }
  const r = parse.result
  const lines = [
    `Worker result: ${r.outcome.toUpperCase()} (self-reported by ${facts.workerName}: verify before relying on it, then call review_worker_task).`,
    head,
    ...(r.note ? [`Note: ${r.note}`] : []),
    ...(r.checks?.length ? ['Checks:', ...r.checks.map(c => `- ${c.name}: ${c.ok ? 'ok' : 'FAILED'}`)] : []),
    ...(r.data !== undefined ? ['Data:', typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 2)] : []),
    ...(r.diff ? ['Diff:', r.diff] : []),
    ...(r.truncated?.length ? [`(${r.truncated.join(' and ')} cut to fit the report limit; read_session shows the whole task.)`] : []),
  ]
  return lines.join('\n')
}

/** What a worker is told at the start of every turn (standing instructions + rules). */
export function buildWorkerContext(input: { workerName: string; scope: string; instructions: string; teamName?: string }): string {
  return [
    '<worker_context>',
    `You are "${input.workerName}", a worker: a cheap, narrowly scoped helper that a team member started for one task${input.teamName ? ` (team ${input.teamName})` : ''}.`,
    `Your scope: ${input.scope}`,
    '',
    '## Standing instructions',
    input.instructions.trim() || '(none)',
    '',
    '## Rules',
    '- Do exactly the task you are given, within your scope. If it falls outside your scope or you cannot do it, say so in the note and report outcome "fail" or "partial" instead of improvising.',
    '- You cannot delegate, start sessions, message other sessions or change team or worker files; those tools are not available to you.',
    '- Work with the access you were given. A refused tool or source is a limit to report, not something to work around.',
    '- Your result is read by another agent, which treats it as data and verifies it. End with the worker-result block described in the task message.',
    TEAM_REPORT_TRUST_LINE,
    '</worker_context>',
  ].join('\n')
}

/** The first message of a worker task, ending with the required return format. */
export function buildWorkerAssignment(input: { from: { sessionId: string; name: string }; workerName: string; task: string; expect: WorkerReturnKind }): string {
  const need = input.expect === 'data' ? '`data` (required)' : input.expect === 'diff' ? '`diff` (required: a unified diff of files changed or proposed)' : 'only `outcome` and `note` (pass/fail)'
  return [
    `[Task for worker "${input.workerName}" from ${input.from.name}]`,
    `Your final message is delivered to session ${input.from.sessionId} automatically.`,
    '',
    '## Task',
    input.task.trim(),
    '',
    '## Required reply format',
    `End your final message with exactly one fenced block. The mandatory content for this task: ${need}.`,
    '```worker-result',
    '{ "outcome": "pass" | "fail" | "partial",',
    '  "note": "<= 300 characters: what was done, what to check",',
    '  "data": <JSON value or string, optional>,',
    '  "diff": "<unified diff, optional>",',
    '  "checks": [ { "name": "...", "ok": true } ] }',
    '```',
    'You may add a short explanation above the block. A reply without a valid block is counted as a failed task.',
  ].join('\n')
}

const asReturnKind = (v: unknown): WorkerReturnKind | undefined => (v === 'data' || v === 'diff' || v === 'pass_fail' ? v : undefined)

// ─── Host ─────────────────────────────────────────────────────────────────────────────────────

/** What the runtime needs from the session manager (closures over `this`, so tests can stub the manager's own methods). */
export interface WorkersHost {
  sessions(): Iterable<ManagedSession>
  getSession(id: string): ManagedSession | undefined
  loadTeams(workspaceRoot: string): AgentTeam[]
  existingSourceSlugs(workspaceRoot: string, slugs: string[] | undefined): string[]
  getPermissionMode(sessionId: string): PermissionMode
  setSessionPermissionMode(sessionId: string, mode: PermissionMode): void
  delegationDepth(session: ManagedSession): number
  /** Nobody answers prompts in this session (CLI runs): its workers inherit that. */
  isUnattended(session: ManagedSession): boolean
  createSession(workspaceId: string, options: Record<string, unknown>): Promise<{ id: string }>
  admitMessage(sessionId: string, message: string): Promise<unknown>
  persistSession(session: ManagedSession): void
  sendEvent(event: Record<string, unknown>, workspaceId: string): void
  finishDelegation(child: ManagedSession, outcome: 'delivered' | 'failed' | 'stopped', text?: string): boolean
  /** Stop a running worker task: end its delegation as stopped and cancel its turn. */
  stopTask(child: ManagedSession, reason: string): void
  /** A line in the transcript of `session` for the user; never sent to the model. */
  notifyInfo(session: ManagedSession, text: string): void
  /** Push the fresh team list to clients (teams:changed). */
  notifyTeamsChanged(workspaceId: string, workspaceRoot: string): void
  /** Decision-model adapter for the duplicate check (null result = unavailable). */
  duplicateDecider(sessionId: string): DuplicateDecider | undefined
  connections(): LlmConnection[]
  defaultConnection(workspaceRoot: string): string | undefined
  /** null = the backend can run a worker; otherwise why not (native Codex without sub-agent control). */
  backendRefusal(connectionSlug: string): string | null
  log: { info(msg: string, ...a: unknown[]): void; warn(msg: string, ...a: unknown[]): void; error(msg: string, ...a: unknown[]): void }
}

interface Caller {
  team: AgentTeam
  config: TeamWorkersConfig
  memberId: string
  profile: TeamProfile
  root: string
  workspaceId: string
}

const NOT_AVAILABLE = 'Workers are not available to this session.'

/** Serialises async work per key: the next task starts when the previous one settles. */
class KeyedMutex {
  private tails = new Map<string, Promise<unknown>>()
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(fn)
    this.tails.set(key, next)
    next.catch(() => {}).finally(() => { if (this.tails.get(key) === next) this.tails.delete(key) })
    return next
  }
}

const keyOf = (workspaceId: string, teamSlug: string, memberId: string) => `${workspaceId}|${teamSlug}|${memberId}`

export class WorkersRuntime {
  private readonly memberLocks = new KeyedMutex()
  /** Slots reserved by `delegate` between the cap check and the session existing (R8). */
  private readonly reserved = new Map<string, number>()
  /** Worker standing instructions as of task start, so a mid-task edit doesn't change a running task's context. */
  private readonly taskContext = new Map<string, string>()
  /** Cost already booked into the stats per session (a revived session finishes again). */
  private readonly bookedCost = new Map<string, number>()
  /** Set while the server itself changes a worker's mode (R2 lowering), so it isn't read as a user raise. */
  private serverModeChange = false

  constructor(private readonly host: WorkersHost) {}

  // ── Identity ────────────────────────────────────────────────────────────────────────────────

  /** R1: a delegated, non-lead member of a team that has workers enabled. Identity comes from the session. */
  private callerOf(managed: ManagedSession): Caller {
    if (isWorkerSession(managed) || !managed.delegation || !managed.team) throw new Error(NOT_AVAILABLE)
    const root = managed.workspace.rootPath
    const team = this.host.loadTeams(root).find(t => t.slug === managed.team!.teamSlug)
    if (!team) throw new Error(NOT_AVAILABLE)
    const memberId = effectiveProfileId(team, managed.team, true)
    const profile = team.profiles.find(p => p.id === memberId)
    if (!memberId || !profile) throw new Error(NOT_AVAILABLE)
    // Members only: the lead plans, members do (a lead owning workers is out of scope)
    if (leadOf(team)?.id === memberId) throw new Error('Workers belong to team members; a team lead delegates to its members instead.')
    if (!team.workers?.enabled) throw new Error('Workers are not enabled for this team. The user turns them on in the team settings.')
    return { team, config: team.workers, memberId, profile, root, workspaceId: managed.workspace.id }
  }

  /** Read-only guidance derived from the same identity and tier checks as worker calls. */
  guidance(managed: ManagedSession): 'available' | 'explore' | 'diagnostics' | 'explore-diagnostics' | 'unavailable' {
    if (managed.codingMode) return 'unavailable'
    try {
      const caller = this.callerOf(managed)
      if (!this.tierCheck(managed, caller.config, caller.root).ok) return this.host.getPermissionMode(managed.id) === 'safe' ? 'explore-diagnostics' : 'diagnostics'
      return this.host.getPermissionMode(managed.id) === 'safe' ? 'explore' : 'available'
    } catch {
      return 'unavailable'
    }
  }

  private memberModel(managed: ManagedSession): { connection?: string; model?: string } {
    return { connection: managed.llmConnection, model: managed.model }
  }

  /** The tier check for this member's live model (R4). */
  private tierCheck(managed: ManagedSession, config: TeamWorkersConfig, root: string): WorkerTierCheck {
    return resolveWorkerModel({
      config,
      member: this.memberModel(managed),
      connections: this.host.connections(),
      defaultConnection: this.host.defaultConnection(root),
    })
  }

  private ownWorker(c: Caller, workerId: string): TeamWorker {
    // Another member's id and a missing one answer the same way (R1)
    let worker: TeamWorker | null = null
    try { worker = typeof workerId === 'string' ? loadWorker(c.root, c.team.slug, c.memberId, workerId) : null } catch { worker = null }
    if (!worker) throw new Error(`Worker "${String(workerId).slice(0, 80)}" not found. Use list_workers to see your workers.`)
    return worker
  }

  // ── Counting (R8) ───────────────────────────────────────────────────────────────────────────

  private runningTasks(workspaceId: string, teamSlug: string, memberId?: string, workerId?: string): ManagedSession[] {
    const out: ManagedSession[] = []
    for (const s of this.host.sessions()) {
      const w = s.delegation?.worker
      if (s.delegation?.kind !== 'worker' || s.delegation.status !== 'running' || !w) continue
      if (s.workspace.id !== workspaceId || w.teamSlug !== teamSlug) continue
      if (memberId && w.memberId !== memberId) continue
      if (workerId && w.workerId !== workerId) continue
      out.push(s)
    }
    return out
  }

  countRunningWorkerTasks(workspaceId: string, teamSlug: string, memberId?: string, workerId?: string): number {
    return this.runningTasks(workspaceId, teamSlug, memberId, workerId).length
  }

  /** Stop running worker tasks (member removed, worker archived or deleted, member session archived). */
  stopWorkerTasks(workspaceId: string, teamSlug: string, memberId: string | undefined, workerId: string | undefined, reason: string): number {
    const tasks = this.runningTasks(workspaceId, teamSlug, memberId, workerId)
    for (const t of tasks) this.host.stopTask(t, reason)
    return tasks.length
  }

  /** The member session itself is archived or deleted: its worker tasks have nobody to report to. */
  stopTasksOfParent(parentId: string, reason: string): number {
    let n = 0
    for (const s of this.host.sessions()) {
      if (s.parentSessionId === parentId && s.delegation?.kind === 'worker' && s.delegation.status === 'running') {
        this.host.stopTask(s, reason)
        n++
      }
    }
    return n
  }

  // ── Tools (R1) ──────────────────────────────────────────────────────────────────────────────

  buildWorkersFns(managed: ManagedSession): WorkersCapability {
    return {
      list: async (req) => this.list(managed, req),
      create: async (req) => this.create(managed, req),
      update: async (req) => this.update(managed, req),
      delegate: async (req) => this.delegate(managed, req),
      archive: async (req) => this.archive(managed, req),
      review: async (req) => this.review(managed, req),
    }
  }

  private viewOf(w: TeamWorker, c: Caller, stats: WorkerStats | undefined, running: number, memberLive: PermissionMode, detail: boolean): WorkerView {
    const last = w.changes[w.changes.length - 1]
    return {
      id: w.id,
      name: w.name,
      scope: w.scope,
      status: w.status,
      permissionMode: w.permissionMode,
      effectiveMode: resolveWorkerMode({ worker: w.permissionMode, teamMax: c.config.maxPermissionMode, memberLive }),
      sources: w.sources,
      returns: w.returns,
      revision: w.revision,
      useCount: stats?.useCount ?? 0,
      ...(stats?.lastUsedAt ? { lastUsedAt: stats.lastUsedAt } : {}),
      running,
      ...(last ? { lastChange: `${last.at} ${last.by}: ${last.note}` } : {}),
      ...(detail ? { instructions: w.instructions, changes: w.changes.map(ch => ({ at: ch.at, by: ch.by, note: ch.note })) } : {}),
    }
  }

  private async list(managed: ManagedSession, req: { workerId?: string; includeArchived?: boolean }): Promise<WorkersListResult> {
    const c = this.callerOf(managed)
    const loaded = listMemberWorkers(c.root, c.team.slug, c.memberId)
    const { stats } = readWorkerStats(c.root, c.team.slug, c.memberId)
    const memberLive = this.host.getPermissionMode(managed.id)
    let workers = loaded.workers
    if (req.workerId) workers = workers.filter(w => w.id === req.workerId)
    if (!req.includeArchived) workers = workers.filter(w => w.status === 'active')
    if (req.workerId && workers.length === 0) throw new Error(`Worker "${req.workerId.slice(0, 80)}" not found. Use list_workers to see your workers.`)
    const check = this.tierCheck(managed, c.config, c.root)
    return {
      caps: {
        maxPerMember: c.config.maxPerMember,
        used: loaded.workers.filter(w => w.status === 'active').length,
        maxConcurrentPerMember: c.config.maxConcurrentPerMember,
        runningForMember: this.countRunningWorkerTasks(c.workspaceId, c.team.slug, c.memberId),
        maxConcurrentPerTeam: c.config.maxConcurrentPerTeam,
        runningForTeam: this.countRunningWorkerTasks(c.workspaceId, c.team.slug),
      },
      maxPermissionMode: c.config.maxPermissionMode,
      memberMode: memberLive,
      workerModel: check.ok && check.workerModel
        ? { ok: true, connection: check.workerModel.connection, model: check.workerModel.model, ...(check.workerModel.tier ? { tier: check.workerModel.tier } : {}) }
        : { ok: false, message: check.message ?? 'No worker model is available for this member.' },
      workers: workers.map(w => this.viewOf(w, c, stats[w.id], this.countRunningWorkerTasks(c.workspaceId, c.team.slug, c.memberId, w.id), memberLive, !!req.workerId)),
    }
  }

  // ── Create / update (R3, R4, R10) ───────────────────────────────────────────────────────────

  private checkText(value: unknown, field: string, max: number, required: boolean): string | undefined {
    if (value === undefined || value === null) {
      if (required) throw new Error(`${field} is required.`)
      return undefined
    }
    if (typeof value !== 'string') throw new Error(`${field} must be text.`)
    const text = value.trim()
    if (required && !text) throw new Error(`${field} is required.`)
    if (text.length > max) throw new Error(`${field} is too long (${text.length} characters; the limit is ${max}).`)
    return text
  }

  private parseMode(value: unknown): PermissionMode | undefined {
    if (value === undefined || value === null || value === '') return undefined
    const mode = typeof value === 'string' ? parsePermissionMode(value) : null
    if (!mode) throw new Error(`permissionMode ${JSON.stringify(value)} is not recognised. Use explore, ask, guarded or allow-all.`)
    return mode
  }

  /** Worker sources must be a subset of the member's own (R3). */
  private checkSources(c: Caller, sources: unknown): string[] | undefined {
    if (sources === undefined || sources === null) return undefined
    if (!Array.isArray(sources) || sources.some(s => typeof s !== 'string')) throw new Error('sources must be a list of source slugs.')
    const wanted = [...new Set(sources as string[])]
    const allowed = new Set(c.profile.sources)
    const outside = wanted.filter(s => !allowed.has(s))
    if (outside.length) {
      throw new Error(`A worker can only use sources its member has. Not yours: ${outside.join(', ')}.${allowed.size ? ` Yours: ${[...allowed].join(', ')}.` : ' You have no sources.'}`)
    }
    return wanted
  }

  /** A worker's mode request is stored as given up to what the team and the member could ever allow. */
  private storedMode(c: Caller, managed: ManagedSession, requested: PermissionMode | undefined, notes: string[]): PermissionMode | undefined {
    if (!requested) return undefined
    const ceiling = minMode(c.config.maxPermissionMode, this.host.getPermissionMode(managed.id))
    const stored = clampPermissionMode(requested, ceiling)
    if (stored !== requested) notes.push(`permissionMode lowered from ${requested} to ${stored} (the team's worker cap and your own mode are the ceiling).`)
    return stored
  }

  private takeChangeAttempt(c: Caller): void {
    if (!takeWorkerChangeAttempt(keyOf(c.workspaceId, c.team.slug, c.memberId))) {
      throw new Error('Too many worker changes in the last hour; reuse a worker or do the work yourself.')
    }
  }

  private async create(managed: ManagedSession, req: Parameters<WorkersCapability['create']>[0]): Promise<{ id: string; revision: string; name: string; notes: string[] }> {
    const c = this.callerOf(managed)
    const name = this.checkText(req?.name, 'name', WORKER_LIMITS.name, true)!
    const scope = this.checkText(req?.scope, 'scope', WORKER_LIMITS.scope, true)!
    const instructions = this.checkText(req?.instructions, 'instructions', WORKER_LIMITS.instructions, true)!
    const returns = req.returns === undefined ? undefined : asReturnKind(req.returns)
    if (req.returns !== undefined && !returns) throw new Error('returns must be data, diff or pass_fail.')
    const notes: string[] = []
    const permissionMode = this.storedMode(c, managed, this.parseMode(req.permissionMode), notes)
    const sources = this.checkSources(c, req.sources)
    // The tier rule at create (R4): refuse now rather than hand out a worker that can never start
    const check = this.tierCheck(managed, c.config, c.root)
    if (!check.ok) throw new Error(check.message ?? 'No worker model is available for this member.')

    return this.memberLocks.run(keyOf(c.workspaceId, c.team.slug, c.memberId), async () => {
      this.takeChangeAttempt(c)
      const existing = listMemberWorkers(c.root, c.team.slug, c.memberId).workers
      const active = existing.filter(w => w.status === 'active')
      if (active.length >= c.config.maxPerMember) {
        throw new Error(`You already have ${active.length} of ${c.config.maxPerMember} workers. Archive or update one (archive_worker / update_worker).`)
      }
      const verdict = await checkDuplicate({
        proposed: { name, scope },
        existing: active,
        distinctFrom: req.distinctFrom,
        decide: this.host.duplicateDecider(managed.id),
      })
      if (!verdict.ok) throw new Error(verdict.message)
      const noteParts = ['created', ...(verdict.distinctFromNotes ?? [])]
      const worker = createWorker(c.root, c.team.slug, c.memberId, {
        name, scope, instructions,
        ...(permissionMode ? { permissionMode } : {}),
        ...(sources ? { sources } : {}),
        ...(returns ? { returns } : {}),
        change: { by: 'owner', note: noteParts.join('; ').slice(0, WORKER_LIMITS.changeNote), sessionId: managed.id },
      })
      this.host.log.info(`[workers] ${managed.id} created worker ${c.team.slug}/${c.memberId}/${worker.id}`)
      this.afterChange(managed, c, `Worker created: "${worker.name}" (${worker.id}). Scope: ${worker.scope}. Mode: ${worker.permissionMode}. Sources: ${worker.sources.length ? worker.sources.join(', ') : 'none'}. Instructions: ${summarize(worker.instructions, 240) ?? ''}`)
      return { id: worker.id, revision: worker.revision, name: worker.name, notes }
    })
  }

  private async update(managed: ManagedSession, req: Parameters<WorkersCapability['update']>[0]): Promise<{ id: string; revision: string; notes: string[] }> {
    const c = this.callerOf(managed)
    const existing = this.ownWorker(c, req?.workerId)
    if (existing.status !== 'active') throw new Error(`Worker "${existing.id}" is archived. Only the user can restore it.`)
    if (typeof req.revision !== 'string' || !req.revision) throw new Error('revision is required (from list_workers).')
    const reason = this.checkText(req.reason, 'reason', WORKER_LIMITS.changeNote, true)!
    const p = req.patch
    if (!p || typeof p !== 'object') throw new Error('patch is required.')
    const notes: string[] = []
    const patch: WorkerPatch = {}
    const name = this.checkText(p.name, 'name', WORKER_LIMITS.name, false)
    if (name !== undefined) { if (!name) throw new Error('name can not be empty.'); patch.name = name }
    const scope = this.checkText(p.scope, 'scope', WORKER_LIMITS.scope, false)
    if (scope !== undefined) { if (!scope) throw new Error('scope can not be empty.'); patch.scope = scope }
    const instructions = this.checkText(p.instructions, 'instructions', WORKER_LIMITS.instructions, false)
    if (instructions !== undefined) { if (!instructions) throw new Error('instructions can not be empty.'); patch.instructions = instructions }
    const mode = this.storedMode(c, managed, this.parseMode(p.permissionMode), notes)
    if (mode) patch.permissionMode = mode
    const sources = this.checkSources(c, p.sources)
    if (sources) patch.sources = sources
    if (p.returns !== undefined) {
      const returns = asReturnKind(p.returns)
      if (!returns) throw new Error('returns must be data, diff or pass_fail.')
      patch.returns = returns
    }
    const fields = Object.keys(patch)
    if (fields.length === 0) throw new Error('The patch changes nothing. Send at least one field.')

    return this.memberLocks.run(keyOf(c.workspaceId, c.team.slug, c.memberId), async () => {
      this.takeChangeAttempt(c)
      if (patch.name !== undefined || patch.scope !== undefined) {
        const others = listMemberWorkers(c.root, c.team.slug, c.memberId).workers.filter(w => w.status === 'active')
        const verdict = await checkDuplicate({
          proposed: { name: patch.name ?? existing.name, scope: patch.scope ?? existing.scope },
          existing: others,
          excludeId: existing.id,
          decide: this.host.duplicateDecider(managed.id),
        })
        if (!verdict.ok) throw new Error(verdict.message)
      }
      let updated: TeamWorker
      try {
        updated = updateWorker(c.root, c.team.slug, c.memberId, existing.id, req.revision, patch, {
          by: 'owner', note: `${reason} [${fields.join(', ')}]`.slice(0, WORKER_LIMITS.changeNote), sessionId: managed.id,
        })
      } catch (error) {
        if (error instanceof TeamStorageError) throw new Error(`${error.message} Call list_workers again for the current revision.`)
        throw error
      }
      this.host.log.info(`[workers] ${managed.id} updated worker ${c.team.slug}/${c.memberId}/${existing.id} (${fields.join(', ')})`)
      if (fields.some(f => (SUBSTANTIVE_FIELDS as readonly string[]).includes(f))) {
        this.afterChange(managed, c, `Worker updated: "${updated.name}" (${updated.id}) — changed ${fields.join(', ')}. Reason: ${reason}. Scope: ${updated.scope}. Mode: ${updated.permissionMode}. Sources: ${updated.sources.length ? updated.sources.join(', ') : 'none'}.${patch.instructions !== undefined ? ` Instructions now: ${summarize(updated.instructions, 240) ?? ''}` : ''}`)
      } else {
        this.host.notifyTeamsChanged(c.workspaceId, c.root)
      }
      return { id: updated.id, revision: updated.revision, notes }
    })
  }

  /**
   * After a change to a worker's standing instructions, scope, mode or sources: tell clients, and in
   * Guarded and Execute (where nobody approved it beforehand) leave a line in the member's
   * transcript so the user sees it afterwards. An info message is shown to the user only; it is
   * never sent to the model, and it needs no new UI.
   */
  private afterChange(managed: ManagedSession, c: Caller, text: string): void {
    this.host.notifyTeamsChanged(c.workspaceId, c.root)
    const mode = this.host.getPermissionMode(managed.id)
    if (mode === 'guarded' || mode === 'allow-all') {
      this.host.notifyInfo(managed, `[Workers] ${text} Review or edit it in Settings → Agent Teams.`)
    }
  }

  // ── Archive and review ──────────────────────────────────────────────────────────────────────

  private async archive(managed: ManagedSession, req: Parameters<WorkersCapability['archive']>[0]): Promise<{ id: string; stoppedTasks: number }> {
    const c = this.callerOf(managed)
    const worker = this.ownWorker(c, req?.workerId)
    const reason = this.checkText(req.reason, 'reason', WORKER_LIMITS.changeNote, true)!
    return this.memberLocks.run(keyOf(c.workspaceId, c.team.slug, c.memberId), async () => {
      if (worker.status === 'archived') return { id: worker.id, stoppedTasks: 0 }
      // Re-read inside the lock: the revision the file has now
      const fresh = this.ownWorker(c, worker.id)
      updateWorker(c.root, c.team.slug, c.memberId, fresh.id, fresh.revision, { status: 'archived' }, {
        by: 'owner', note: `archived: ${reason}`.slice(0, WORKER_LIMITS.changeNote), sessionId: managed.id,
      })
      const stoppedTasks = this.stopWorkerTasks(c.workspaceId, c.team.slug, c.memberId, fresh.id, 'its worker was archived')
      this.host.notifyTeamsChanged(c.workspaceId, c.root)
      return { id: fresh.id, stoppedTasks }
    })
  }

  private async review(managed: ManagedSession, req: Parameters<WorkersCapability['review']>[0]): Promise<{ recorded: true }> {
    const c = this.callerOf(managed)
    const verdict = req?.verdict
    if (verdict !== 'accepted' && verdict !== 'reworked' && verdict !== 'discarded') throw new Error('verdict must be accepted, reworked or discarded.')
    const notFound = () => new Error(`Worker task ${String(req?.sessionId).slice(0, 80)} not found. Use check_delegations to see your worker tasks.`)
    const task = typeof req.sessionId === 'string' ? this.host.getSession(req.sessionId) : undefined
    const w = task?.delegation?.worker
    // Own tasks only: same workspace, team and member; anything else reads as "not found"
    if (!task || !w || task.delegation?.kind !== 'worker' || task.workspace.id !== c.workspaceId || w.teamSlug !== c.team.slug || w.memberId !== c.memberId) throw notFound()
    if (task.delegation.status === 'running') throw new Error('That task is still running; review it when its report arrives.')
    const previous = w.verdict
    task.delegation = { ...task.delegation, worker: { ...w, verdict } }
    this.host.persistSession(task)
    this.host.sendEvent({ type: 'session_metadata_changed', sessionId: task.id, changes: { delegation: task.delegation } }, task.workspace.id)
    try {
      updateWorkerStats(c.root, c.team.slug, c.memberId, w.workerId, s => {
        const verdicts = { ...s.verdicts }
        if (previous && verdicts[previous] > 0) verdicts[previous]--
        verdicts[verdict]++
        return { ...s, verdicts }
      })
    } catch (error) {
      this.host.log.warn('[workers] could not record the verdict in the stats:', error)
    }
    return { recorded: true }
  }

  // ── Delegate: start a worker task (R2–R8) ───────────────────────────────────────────────────

  private async delegate(managed: ManagedSession, req: Parameters<WorkersCapability['delegate']>[0]): Promise<WorkerTaskStarted> {
    const c = this.callerOf(managed)
    const worker = this.ownWorker(c, req?.workerId)
    if (worker.status !== 'active') throw new Error(`Worker "${worker.id}" is archived and can't take tasks. Only the user can restore it.`)
    const task = this.checkText(req.task, 'task', 8000, true)!
    const title = this.checkText(req.title, 'title', 200, false)
    const expect = req.expect === undefined ? worker.returns : asReturnKind(req.expect)
    if (!expect) throw new Error('expect must be data, diff or pass_fail.')
    const notes: string[] = []

    // R6 depth
    const depth = this.host.delegationDepth(managed) + 1
    if (depth > MAX_DELEGATION_DEPTH) {
      throw new Error(`Delegation is limited to ${MAX_DELEGATION_DEPTH} levels deep and this session is already at level ${depth - 1}. Do this work yourself, or finish with what you have and let your parent decide.`)
    }

    // R4: the tier rule and the model, re-checked at every start against the member's live model
    const check = this.tierCheck(managed, c.config, c.root)
    if (!check.ok || !check.workerModel) throw new Error(check.message ?? 'No worker model is available for this member.')
    const model = check.workerModel
    const backendRefusal = this.host.backendRefusal(model.connection)
    if (backendRefusal) throw new Error(backendRefusal)

    // R2: the mode chain (lower-only requests; never an Ask-mode escalation)
    const memberLive = this.host.getPermissionMode(managed.id)
    const requested = this.parseMode(req.permissionMode)
    if (requested && modeIndex(requested) > modeIndex(worker.permissionMode)) notes.push(`permissionMode ${requested} ignored: a task can only lower the worker's own mode (${worker.permissionMode}).`)
    const effective = resolveWorkerMode({ worker: worker.permissionMode, requested, teamMax: c.config.maxPermissionMode, memberLive })
    if (effective !== worker.permissionMode && !(requested && modeIndex(requested) < modeIndex(worker.permissionMode))) {
      notes.push(`Mode lowered to ${effective}: the worker file asks for ${worker.permissionMode}, the team's cap is ${c.config.maxPermissionMode} and your mode is ${memberLive}.`)
    }

    // R3: sources = worker ∩ member profile ∩ the member session's enabled sources, existing ones only
    const enabled = new Set(managed.enabledSourceSlugs ?? [])
    const profileSources = new Set(c.profile.sources)
    const sourceCeiling = this.host.existingSourceSlugs(c.root, worker.sources.filter(s => profileSources.has(s) && enabled.has(s)))
    const dropped = worker.sources.filter(s => !sourceCeiling.includes(s))
    if (dropped.length) notes.push(`Sources narrowed: ${dropped.join(', ')} not available to you right now, so the worker doesn't get them.`)

    // R8: caps, counted from live sessions across all of the member's sessions. The check and the
    // reservation are synchronous (no await between them), so concurrent calls can't both pass.
    const memberKey = keyOf(c.workspaceId, c.team.slug, c.memberId)
    const teamKey = `${c.workspaceId}|${c.team.slug}|`
    const reservedFor = (prefix: string, exact?: string) => {
      let n = 0
      for (const [k, v] of this.reserved) if (exact ? k === exact : k.startsWith(prefix)) n += v
      return n
    }
    const memberRunning = this.countRunningWorkerTasks(c.workspaceId, c.team.slug, c.memberId) + reservedFor('', memberKey)
    if (memberRunning >= c.config.maxConcurrentPerMember) {
      throw new Error(`${memberRunning} of ${c.config.maxConcurrentPerMember} worker tasks are running. Wait for a report (check_delegations) or do this yourself.`)
    }
    const teamRunning = this.countRunningWorkerTasks(c.workspaceId, c.team.slug) + reservedFor(teamKey)
    if (teamRunning >= c.config.maxConcurrentPerTeam) {
      throw new Error(`The team already has ${teamRunning} of ${c.config.maxConcurrentPerTeam} worker tasks running. Wait for a report or do this yourself.`)
    }
    this.reserved.set(memberKey, (this.reserved.get(memberKey) ?? 0) + 1)
    const release = () => {
      const left = (this.reserved.get(memberKey) ?? 1) - 1
      if (left > 0) this.reserved.set(memberKey, left)
      else this.reserved.delete(memberKey)
    }
    let released = false
    const releaseOnce = () => { if (!released) { released = true; release() } }

    const taskTitle = (title?.trim() || task.split('\n')[0]!.trim()).slice(0, 80) || worker.name
    try {
      const created = await this.host.createSession(c.workspaceId, {
        name: `${worker.name} · ${taskTitle}`,
        llmConnection: model.connection,
        model: model.model,
        thinkingLevel: WORKER_THINKING_LEVEL,
        enabledSourceSlugs: sourceCeiling,
        permissionMode: effective,
        workingDirectory: managed.workingDirectory,
        parentSessionId: managed.id,
        ...(this.host.isUnattended(managed) ? { unattended: true } : {}),
      })
      const child = this.host.getSession(created.id)
      if (!child) throw new Error('The worker session could not be created.')
      const now = Date.now()
      // No `team` binding: a worker is not a member (R5); its identity is the delegation record
      child.delegation = {
        kind: 'worker', title: taskTitle, task, status: 'running', startedAt: now, updatedAt: now, depth, rounds: 0,
        worker: {
          teamSlug: c.team.slug, memberId: c.memberId, workerId: worker.id,
          connection: model.connection, model: model.model,
          modeCeiling: effective, sourceCeiling,
        },
      }
      this.taskContext.set(child.id, buildWorkerContext({ workerName: worker.name, scope: worker.scope, instructions: worker.instructions, teamName: c.team.name }))
      this.host.persistSession(child)
      this.host.sendEvent({ type: 'session_metadata_changed', sessionId: child.id, changes: { delegation: child.delegation } }, child.workspace.id)
      releaseOnce() // it counts as running from here on

      try {
        updateWorkerStats(c.root, c.team.slug, c.memberId, worker.id, s => ({
          ...s, useCount: s.useCount + 1, lastUsedAt: now, lastModel: { connection: model.connection, model: model.model },
        }))
      } catch (error) {
        this.host.log.warn('[workers] could not update the stats:', error)
      }

      const message = buildWorkerAssignment({ from: { sessionId: managed.id, name: managed.name ?? managed.id }, workerName: worker.name, task, expect })
      this.host.admitMessage(child.id, message).catch(error => {
        this.host.log.error(`[workers] Could not start ${child.id}:`, error)
        this.host.finishDelegation(child, 'failed', `it could not start: ${error instanceof Error ? error.message : String(error)}`)
      })
      this.host.log.info(`[workers] ${managed.id} → ${c.team.slug}/${c.memberId}/${worker.id} in ${child.id} [${effective}, ${model.connection}/${model.model}]`)
      return {
        sessionId: child.id, workerId: worker.id, workerName: worker.name,
        connection: model.connection, model: model.model, effectiveMode: effective, notes,
      }
    } finally {
      releaseOnce()
    }
  }

  // ── Session hooks ───────────────────────────────────────────────────────────────────────────

  /** The context a worker session sends with every turn (R5: handled before any chief/profile branch). */
  buildContext(session: ManagedSession): string | null {
    const cached = this.taskContext.get(session.id)
    if (cached) return cached
    // After a restart: read the worker's file again (R9 checks live in the storage layer)
    const w = session.delegation?.worker
    if (!w) return null
    let worker: TeamWorker | null = null
    try { worker = loadWorker(session.workspace.rootPath, w.teamSlug, w.memberId, w.workerId) } catch { worker = null }
    const team = this.host.loadTeams(session.workspace.rootPath).find(t => t.slug === w.teamSlug)
    const context = buildWorkerContext({
      workerName: worker?.name ?? w.workerId,
      scope: worker?.scope ?? '(the worker file is no longer available)',
      instructions: worker?.instructions ?? '',
      teamName: team?.name,
    })
    this.taskContext.set(session.id, context)
    return context
  }

  /**
   * The current content of one of the caller's workers, for the before side of the Ask prompt of
   * `update_worker` (R12). Resolved through the same caller guard as the tool itself; null when the
   * caller isn't a member of a workers-enabled team or the worker can't be read.
   */
  snapshotForPrompt(session: ManagedSession, workerId: string): { name: string; scope: string; instructions: string; permissionMode: string; sources: string[]; returns: string } | null {
    try {
      const c = this.callerOf(session)
      const w = loadWorker(c.root, c.team.slug, c.memberId, workerId)
      return w ? { name: w.name, scope: w.scope, instructions: w.instructions, permissionMode: w.permissionMode, sources: w.sources, returns: w.returns } : null
    } catch {
      return null
    }
  }

  /** Name, role and team for the report a worker task sends its member. */
  reportIdentity(child: ManagedSession): { profileName: string; role: string; teamName: string } | undefined {
    const w = child.delegation?.kind === 'worker' ? child.delegation.worker : undefined
    if (!w) return undefined
    let name = w.workerId
    try { name = loadWorker(child.workspace.rootPath, w.teamSlug, w.memberId, w.workerId)?.name ?? w.workerId } catch { /* keep the id */ }
    const team = this.host.loadTeams(child.workspace.rootPath).find(t => t.slug === w.teamSlug)
    return { profileName: safeLabel(name), role: 'worker', teamName: safeLabel(team?.name ?? w.teamSlug) }
  }

  private costOf(child: ManagedSession): { costUsd: number; costUnknown: boolean } {
    const usage = child.tokenUsage
    return { costUsd: usage?.costUsd ?? 0, costUnknown: usage?.costUnknown === true }
  }

  /**
   * A worker task ends (called by finishDelegation before the record is written): parse §7's result
   * on delivery, book the outcome and cost into the stats, and return the text the member gets.
   * Also runs the R15 audit: a task that ran above its ceiling is reported as failed.
   */
  onTaskFinish(child: ManagedSession, outcome: 'delivered' | 'failed' | 'stopped', text?: string): { outcome: 'delivered' | 'failed' | 'stopped'; text?: string } {
    const w = child.delegation?.worker
    if (!w || !child.delegation) return { outcome, text }
    let finalOutcome = outcome
    let finalText = text
    let result: WorkerResultSummary | undefined
    if (outcome === 'delivered' && !this.ceilingHolds(child)) {
      finalOutcome = 'failed'
      finalText = 'worker ceiling exceeded: the session ran above the mode or sources it was given'
      this.host.log.error(`[workers] worker ceiling exceeded at finish in ${child.id}`)
    }
    const { costUsd, costUnknown } = this.costOf(child)
    const facts: WorkerReportFacts = { workerName: this.reportIdentity(child)?.profileName ?? w.workerId, model: { connection: w.connection, model: w.model }, costUsd, costUnknown }
    if (finalOutcome === 'delivered') {
      const parsed = parseWorkerResult(finalText)
      result = parsed.ok ? { outcome: parsed.result.outcome, ...(parsed.result.note ? { note: parsed.result.note } : {}) } : { outcome: 'unstructured' }
      finalText = formatWorkerReport(parsed, finalText, facts)
    } else if (finalOutcome === 'failed') {
      result = { outcome: 'fail', ...(finalText ? { note: summarize(finalText, MAX_WORKER_NOTE_CHARS) } : {}) }
    }
    if (result) child.delegation = { ...child.delegation, worker: { ...w, result } }
    this.bookStats(child, w.teamSlug, w.memberId, w.workerId, result?.outcome, costUsd, costUnknown)
    return { outcome: finalOutcome, text: finalText }
  }

  private bookStats(child: ManagedSession, teamSlug: string, memberId: string, workerId: string, outcome: WorkerResultSummary['outcome'] | undefined, costUsd: number, costUnknown: boolean): void {
    const already = this.bookedCost.get(child.id)
    const delta = Math.max(0, costUsd - (already ?? 0))
    this.bookedCost.set(child.id, costUsd)
    try {
      updateWorkerStats(child.workspace.rootPath, teamSlug, memberId, workerId, s => {
        const outcomes = { ...s.outcomes }
        if (outcome === 'pass') outcomes.pass++
        else if (outcome === 'partial') outcomes.partial++
        else if (outcome === 'fail') outcomes.fail++
        else if (outcome === 'unstructured') outcomes.unstructured++
        return {
          ...s, outcomes,
          costUsd: s.costUsd + delta,
          costUnknownTasks: s.costUnknownTasks + (costUnknown && already === undefined ? 1 : 0),
        }
      })
    } catch (error) {
      this.host.log.warn('[workers] could not book the task into the stats:', error)
    }
  }

  /** A report re-sent after a restart: format the recovered final reply like a live one. */
  formatRecoveredReport(child: ManagedSession, finalText: string | undefined): string | undefined {
    const w = child.delegation?.worker
    if (!w) return finalText
    const { costUsd, costUnknown } = this.costOf(child)
    return formatWorkerReport(parseWorkerResult(finalText), finalText, {
      workerName: this.reportIdentity(child)?.profileName ?? w.workerId, model: { connection: w.connection, model: w.model }, costUsd, costUnknown,
    })
  }

  // ── Ceiling (R2 lowering, R3 activation, R15 audit) ─────────────────────────────────────────

  /** R3: may this worker session turn `slug` on? Outside the ceiling computed at start, never. */
  isSourceAllowed(session: ManagedSession, slug: string): boolean {
    const w = session.delegation?.kind === 'worker' ? session.delegation.worker : undefined
    if (!w) return true
    return w.sourceCeiling.includes(slug)
  }

  /**
   * A worker session's mode was set through the session manager. The server's own lowering is not a
   * user action; anything above the ceiling is the user switching the session by hand and is
   * recorded on the delegation (R15), never silently allowed to stand as the ceiling.
   */
  onModeSet(session: ManagedSession, mode: PermissionMode): void {
    const w = session.delegation?.kind === 'worker' ? session.delegation.worker : undefined
    if (!w || this.serverModeChange) return
    if (modeIndex(mode) > modeIndex(w.modeCeiling)) {
      session.delegation = { ...session.delegation!, worker: { ...w, userRaisedMode: mode } }
      this.host.persistSession(session)
      this.host.sendEvent({ type: 'session_metadata_changed', sessionId: session.id, changes: { delegation: session.delegation } }, session.workspace.id)
      this.host.log.warn(`[workers] ${session.id}: the user raised a worker above its ceiling (${w.modeCeiling} → ${mode})`)
    } else if (w.userRaisedMode) {
      session.delegation = { ...session.delegation!, worker: { ...w, userRaisedMode: undefined } }
      this.host.persistSession(session)
    }
  }

  /** The mode an accepted plan may switch a worker to: never above its ceiling (R2). */
  clampToCeiling(session: ManagedSession, mode: PermissionMode): PermissionMode {
    const w = session.delegation?.kind === 'worker' ? session.delegation.worker : undefined
    return w ? clampPermissionMode(mode, w.modeCeiling) : mode
  }

  /** The member's mode was lowered: its running worker tasks follow (R2). */
  onMemberModeChanged(member: ManagedSession, mode: PermissionMode): void {
    for (const child of this.host.sessions()) {
      const w = child.delegation?.kind === 'worker' ? child.delegation.worker : undefined
      if (!w || child.parentSessionId !== member.id || child.delegation!.status !== 'running') continue
      const lowered = minMode(w.modeCeiling, mode)
      if (lowered !== w.modeCeiling) {
        child.delegation = { ...child.delegation!, worker: { ...w, modeCeiling: lowered, ...(w.userRaisedMode && modeIndex(w.userRaisedMode) > modeIndex(lowered) ? { userRaisedMode: undefined } : {}) } }
        this.host.persistSession(child)
        this.host.sendEvent({ type: 'session_metadata_changed', sessionId: child.id, changes: { delegation: child.delegation } }, child.workspace.id)
      }
      if (modeIndex(this.host.getPermissionMode(child.id)) > modeIndex(lowered)) {
        this.serverModeChange = true
        try { this.host.setSessionPermissionMode(child.id, lowered) } finally { this.serverModeChange = false }
        this.host.log.info(`[workers] ${child.id}: mode lowered to ${lowered} with its member`)
      }
    }
  }

  private ceilingHolds(session: ManagedSession): boolean {
    const w = session.delegation?.worker
    if (!w) return true
    const live = this.host.getPermissionMode(session.id)
    const allowed = w.userRaisedMode && modeIndex(w.userRaisedMode) > modeIndex(w.modeCeiling) ? w.userRaisedMode : w.modeCeiling
    if (modeIndex(live) > modeIndex(allowed)) return false
    const outside = (session.enabledSourceSlugs ?? []).filter(s => !w.sourceCeiling.includes(s))
    return outside.length === 0
  }

  /**
   * R15 at turn start: a worker above its ceiling without a user's say-so is stopped and reported
   * as failed. Returns false when the task was stopped (the turn must not run).
   */
  auditTurnStart(session: ManagedSession): boolean {
    if (!isWorkerSession(session) || session.delegation?.status !== 'running') return true
    if (this.ceilingHolds(session)) return true
    this.host.log.error(`[workers] worker ceiling exceeded at turn start in ${session.id}`)
    this.host.finishDelegation(session, 'failed', 'worker ceiling exceeded: the session was above the mode or sources it was given')
    this.host.stopTask(session, 'worker ceiling exceeded')
    return false
  }

  /** A user changed a worker session's sources by hand: that is recorded as the new ceiling. */
  onUserSetSources(session: ManagedSession, slugs: string[]): void {
    const w = session.delegation?.kind === 'worker' ? session.delegation.worker : undefined
    if (!w) return
    session.delegation = { ...session.delegation!, worker: { ...w, sourceCeiling: [...slugs] } }
    this.host.persistSession(session)
  }

  /** Forget in-memory state of a deleted session. */
  forget(sessionId: string): void {
    this.taskContext.delete(sessionId)
    this.bookedCost.delete(sessionId)
  }
}

export type { SessionDelegation }
