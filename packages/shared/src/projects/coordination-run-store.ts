import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../utils/files.ts'
import { readTextNoFollow } from './safe-file.ts'
import type {
  CoordinationRun, CoordinationStatus, DirectionalPolicy, PeerBrief, ReviewedPeer, StartCoordination,
} from './coordination-contract.ts'
import { isolatedAttempt, validateCoordinationInput, type IsolatedReplyAdapter } from './coordination-scheduler.ts'

const MAX_BYTES = 8 * 1024 * 1024
const MAX_RUNS = 30
const MAX_POLICIES = 1000
const MAX_MESSAGE_BYTES = 4000
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export const COORDINATION_INVALID = 'COORDINATION_INVALID'
export const COORDINATION_UNAVAILABLE = 'COORDINATION_UNAVAILABLE'
export const COORDINATION_CONFLICT = 'COORDINATION_CONFLICT'
export const COORDINATION_RUN_CAPACITY = 'COORDINATION_RUN_CAPACITY'

export function coordinationId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f]/.test(value)
}

export interface CoordinationEdge {
  id: string
  /** Trusted endpoint identities, provider selection and permission stamps. */
  binding: string
  idle: boolean
}

export interface CoordinationHost {
  projectAvailable(projectId: string): boolean
  edge(fromProjectId: string, toProjectId: string): CoordinationEdge | null
}

type StoredPolicy = DirectionalPolicy & { edgeId: string; revision: string }

function reviewApproval(edgeId: string, binding: string, outgoing: string, incoming: string): string {
  return createHash('sha256').update(JSON.stringify([edgeId, binding, outgoing, incoming])).digest('hex')
}
type PeerState = 'queued' | 'claimed' | 'answered' | 'needs_review'
interface StoredPeer {
  brief: PeerBrief
  edgeId: string
  binding: string
  outgoingRevision: string
  incomingRevision: string
  state: PeerState
  result?: string
  manual?: { requestId: string; submittedAt: number }
  reason?: string
  changedAt: number
}
interface StoredRun {
  id: string
  requestId: string
  hubProjectId: string
  budget: CoordinationRun['budget']
  startedAt: number
  deadline: number
  attempts: number
  status: CoordinationStatus
  peers: StoredPeer[]
}
interface State { version: 1; policies: StoredPolicy[]; runs: StoredRun[] }

function manualApproval(run: StoredRun, peer: StoredPeer): string {
  return createHash('sha256').update(JSON.stringify(['submitReply', run.id, run.hubProjectId, peer.brief.projectId, peer.edgeId, peer.binding, peer.outgoingRevision, peer.incomingRevision])).digest('hex')
}

const statuses = new Set(['running', 'needs_review', 'completed', 'stopped', 'expired'])
const peerStates = new Set(['queued', 'claimed', 'answered', 'needs_review'])

function readState(path: string): State {
  const read = readTextNoFollow(path, MAX_BYTES)
  if (read.problem || read.truncated) throw new Error(COORDINATION_UNAVAILABLE)
  if (read.text === null) return { version: 1, policies: [], runs: [] }
  try {
    const state: State = JSON.parse(read.text)
    if (state.version !== 1 || !Array.isArray(state.policies) || state.policies.length > MAX_POLICIES ||
        !Array.isArray(state.runs) || state.runs.length > MAX_RUNS) throw new Error()
    for (const policy of state.policies) {
      if (![policy.fromProjectId, policy.toProjectId, policy.edgeId, policy.revision].every(coordinationId) ||
          typeof policy.automation !== 'boolean' || typeof policy.contract !== 'boolean') throw new Error()
    }
    for (const run of state.runs) {
      if (![run.id, run.requestId, run.hubProjectId].every(coordinationId) || !statuses.has(run.status) ||
          !Number.isSafeInteger(run.startedAt) || !Number.isSafeInteger(run.deadline) ||
          !Number.isInteger(run.attempts) || run.attempts < 0 || !run.budget || !Array.isArray(run.peers)) throw new Error()
      validateCoordinationInput(run.peers.map(peer => peer.brief), run.budget)
      for (const peer of run.peers) {
        if (![peer.brief.projectId, peer.edgeId, peer.outgoingRevision, peer.incomingRevision].every(coordinationId) ||
            typeof peer.binding !== 'string' || peer.binding.length > 4000 || !peerStates.has(peer.state) ||
            !Number.isSafeInteger(peer.changedAt) ||
            (peer.manual !== undefined && (!peer.manual || !coordinationId(peer.manual.requestId) || !Number.isSafeInteger(peer.manual.submittedAt) || typeof peer.result !== 'string' || !peer.result.trim() || Buffer.byteLength(peer.result) > MAX_MESSAGE_BYTES)) ||
            (peer.result !== undefined && (typeof peer.result !== 'string' || peer.result.length > 16000))) throw new Error()
      }
    }
    return state
  } catch {
    throw new Error(COORDINATION_UNAVAILABLE)
  }
}

export class CoordinationRunStore {
  private readonly path: string
  private readonly inFlight = new Map<string, AbortController>()

  constructor(
    private readonly directory: string,
    private readonly host: CoordinationHost,
    private readonly adapter?: IsolatedReplyAdapter,
    private readonly now: () => number = Date.now,
  ) {
    this.path = join(directory, 'project-coordination.json')
    const state = readState(this.path)
    const interrupted = state.runs.flatMap(run => run.peers.filter(peer => peer.state === 'claimed'))
    if (interrupted.length) {
      for (const peer of interrupted) this.review(peer, 'delivery_unconfirmed')
      for (const run of state.runs) this.updateStatus(run)
      this.write(state)
    }
  }

  private write(state: State): void {
    const text = JSON.stringify(state)
    if (state.runs.length > MAX_RUNS || state.policies.length > MAX_POLICIES ||
        Buffer.byteLength(text) > MAX_BYTES) throw new Error(COORDINATION_UNAVAILABLE)
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(this.path, text, { mode: 0o600 })
  }

  private policy(state: State, from: string, to: string, edgeId: string): StoredPolicy | undefined {
    return state.policies.find(policy => policy.fromProjectId === from && policy.toProjectId === to && policy.edgeId === edgeId)
  }

  setPolicy(policy: DirectionalPolicy): void {
    if (!policy || !coordinationId(policy.fromProjectId) || !coordinationId(policy.toProjectId) ||
        typeof policy.automation !== 'boolean' || typeof policy.contract !== 'boolean') throw new Error(COORDINATION_INVALID)
    const edge = this.host.edge(policy.fromProjectId, policy.toProjectId)
    if (!edge) throw new Error(COORDINATION_UNAVAILABLE)
    const state = readState(this.path)
    const prior = this.policy(state, policy.fromProjectId, policy.toProjectId, edge.id)
    if (prior?.automation === policy.automation && prior.contract === policy.contract) return
    state.policies = state.policies.filter(item => item.fromProjectId !== policy.fromProjectId || item.toProjectId !== policy.toProjectId)
    if (policy.automation || policy.contract) {
      state.policies.push({
        fromProjectId: policy.fromProjectId, toProjectId: policy.toProjectId,
        automation: policy.automation, contract: policy.contract, edgeId: edge.id, revision: randomUUID(),
      })
    }
    this.write(state)
  }

  contractGrant(from: string, to: string): string | null {
    const edge = this.host.edge(from, to)
    if (!edge) return null
    const policy = this.policy(readState(this.path), from, to, edge.id)
    return policy?.contract ? policy.revision : null
  }

  policies(projectId: string): DirectionalPolicy[] {
    if (!this.host.projectAvailable(projectId)) throw new Error(COORDINATION_UNAVAILABLE)
    return readState(this.path).policies.flatMap(({ edgeId, fromProjectId, toProjectId, automation, contract, revision }) => {
      if (fromProjectId !== projectId && toProjectId !== projectId) return []
      return this.host.edge(fromProjectId, toProjectId)?.id === edgeId ? [{ fromProjectId, toProjectId, automation, contract, revision }] : []
    })
  }

  runApprovals(projectId: string): ReviewedPeer[] {
    if (!this.host.projectAvailable(projectId)) throw new Error(COORDINATION_UNAVAILABLE)
    const state = readState(this.path)
    return state.policies.flatMap(policy => {
      if (policy.fromProjectId !== projectId || !policy.automation) return []
      const edge = this.host.edge(projectId, policy.toProjectId)
      if (!edge || edge.id !== policy.edgeId) return []
      const incoming = this.policy(state, policy.toProjectId, projectId, edge.id)
      return incoming?.automation ? [{
        projectId: policy.toProjectId,
        approval: reviewApproval(edge.id, edge.binding, policy.revision, incoming.revision),
      }] : []
    })
  }

  start(input: StartCoordination): CoordinationRun {
    if (!input || !coordinationId(input.requestId) || !coordinationId(input.hubProjectId) ||
        !Array.isArray(input.briefs) || !input.briefs.every(item => item && coordinationId(item.projectId) && coordinationId(item.approval)) ||
        (input.budget !== undefined && (!input.budget || typeof input.budget !== 'object' || Array.isArray(input.budget)))) {
      throw new Error(COORDINATION_INVALID)
    }
    const budget = validateCoordinationInput(input.briefs, input.budget)
    if (budget.maxAttempts < input.briefs.length) throw new Error(COORDINATION_INVALID)
    if (!this.host.projectAvailable(input.hubProjectId)) throw new Error(COORDINATION_UNAVAILABLE)
    const state = readState(this.path)
    const old = state.runs.find(run => run.hubProjectId === input.hubProjectId && run.requestId === input.requestId)
    const briefs = input.briefs.map(({ projectId, text }) => ({ projectId, text }))
    if (briefs.some(brief => Buffer.byteLength(brief.text) > MAX_MESSAGE_BYTES)) throw new Error(COORDINATION_INVALID)
    if (old) {
      if (JSON.stringify(old.budget) !== JSON.stringify(budget) ||
          JSON.stringify(old.peers.map(peer => peer.brief)) !== JSON.stringify(briefs) ||
          old.peers.some((peer, index) => reviewApproval(peer.edgeId, peer.binding, peer.outgoingRevision, peer.incomingRevision) !== input.briefs[index]?.approval)) {
        throw new Error(COORDINATION_CONFLICT)
      }
      return this.view(state, old, input.hubProjectId)
    }
    const now = this.now()
    const peers = briefs.map((brief, index) => {
      const edge = this.host.edge(input.hubProjectId, brief.projectId)
      const outgoing = edge && this.policy(state, input.hubProjectId, brief.projectId, edge.id)
      const incoming = edge && this.policy(state, brief.projectId, input.hubProjectId, edge.id)
      if (!edge || !outgoing?.automation || !incoming?.automation) throw new Error(COORDINATION_UNAVAILABLE)
      if (input.briefs[index]?.approval !== reviewApproval(edge.id, edge.binding, outgoing.revision, incoming.revision)) {
        throw new Error(COORDINATION_CONFLICT)
      }
      return {
        brief, edgeId: edge.id, binding: edge.binding, outgoingRevision: outgoing.revision,
        incomingRevision: incoming.revision, changedAt: now, state: 'queued' as const,
      }
    })
    state.runs = state.runs.filter(run => run.status === 'running' || run.startedAt + RETENTION_MS > now)
    if (state.runs.length >= MAX_RUNS) throw new Error(COORDINATION_RUN_CAPACITY)
    const run: StoredRun = {
      id: randomUUID(), requestId: input.requestId, hubProjectId: input.hubProjectId, budget,
      startedAt: now, deadline: now + budget.durationMinutes * 60_000, attempts: 0, status: 'running', peers,
    }
    state.runs.push(run)
    this.write(state)
    return this.view(state, run, input.hubProjectId)
  }

  stop(projectId: string, runId: string): void {
    if (!this.host.projectAvailable(projectId)) throw new Error(COORDINATION_UNAVAILABLE)
    const state = readState(this.path)
    const run = state.runs.find(item => item.id === runId && item.hubProjectId === projectId)
    if (!run) throw new Error(COORDINATION_UNAVAILABLE)
    if (run.status !== 'running' && run.status !== 'needs_review') return
    run.status = 'stopped'
    this.write(state)
    for (const peer of run.peers) this.inFlight.get(this.claimKey(run, peer))?.abort()
  }

  runs(projectId: string): CoordinationRun[] {
    if (!this.host.projectAvailable(projectId)) throw new Error(COORDINATION_UNAVAILABLE)
    const state = readState(this.path)
    return state.runs.flatMap(run => {
      if (run.hubProjectId === projectId) return [this.view(state, run, projectId)]
      if (!run.peers.some(peer => peer.brief.projectId === projectId && this.sharedEdge(state, run, peer))) return []
      return [this.view(state, run, projectId)]
    })
  }

  taskAudiences(runIds: Set<string>): Map<string, string[]> {
    if (!runIds.size) return new Map()
    const audiences = new Map<string, string[]>()
    const state = readState(this.path)
    for (const run of state.runs) {
      if (!runIds.has(run.id) || !this.host.projectAvailable(run.hubProjectId)) continue
      audiences.set(run.id, [run.hubProjectId, ...run.peers.filter(peer => this.sharedEdge(state, run, peer)).map(peer => peer.brief.projectId)])
    }
    return audiences
  }

  taskAudience(runId: string): string[] | null {
    return this.taskAudiences(new Set([runId])).get(runId) ?? null
  }

  submitReply(projectId: string, runId: string, input: { requestId: string; approval: string; text: string }): void {
    if (!coordinationId(projectId) || !coordinationId(runId) || !input || !coordinationId(input.requestId) || !coordinationId(input.approval) || typeof input.text !== 'string' || !input.text.trim() || Buffer.byteLength(input.text) > MAX_MESSAGE_BYTES) throw new Error(COORDINATION_INVALID)
    const state = readState(this.path)
    const run = state.runs.find(item => item.id === runId)
    const peer = run?.peers.find(item => item.brief.projectId === projectId)
    if (!run || !peer || !this.host.projectAvailable(projectId) || !this.host.projectAvailable(run.hubProjectId) || !this.edge(state, run, peer)) throw new Error(COORDINATION_UNAVAILABLE)
    const approval = manualApproval(run, peer)
    if (input.approval !== approval) throw new Error(COORDINATION_CONFLICT)
    if (peer.manual) {
      if (peer.manual.requestId === input.requestId && peer.result === input.text) return
      throw new Error(COORDINATION_CONFLICT)
    }
    const now = this.now()
    if (run.status !== 'needs_review' || peer.state !== 'needs_review' || now >= run.deadline) throw new Error(COORDINATION_CONFLICT)
    peer.result = input.text
    peer.manual = { requestId: input.requestId, submittedAt: now }
    peer.changedAt = peer.manual.submittedAt
    delete peer.reason
    this.write(state)
  }

  complete(projectId: string, runId: string): void {
    const state = readState(this.path)
    const run = state.runs.find(item => item.id === runId && item.hubProjectId === projectId)
    if (!run || !this.host.projectAvailable(projectId)) throw new Error(COORDINATION_UNAVAILABLE)
    if ((run.status !== 'needs_review' && run.status !== 'completed') ||
        !run.peers.every(peer => this.currentResult(state, run, peer))) throw new Error(COORDINATION_CONFLICT)
    if (run.status === 'completed') return
    run.status = 'completed'
    this.write(state)
  }

  private currentResult(state: State, run: StoredRun, peer: StoredPeer): boolean {
    return this.host.projectAvailable(peer.brief.projectId) && !!this.edge(state, run, peer) &&
      (peer.state === 'answered' || !!peer.manual) && typeof peer.result === 'string' && !!peer.result.trim()
  }

  private view(state: State, run: StoredRun, projectId: string): CoordinationRun {
    const hub = run.hubProjectId === projectId
    const peers = run.peers.filter(peer => hub || peer.brief.projectId === projectId)
    const status = hub || run.status === 'stopped' || run.status === 'expired'
      ? run.status : run.status === 'completed' ? 'completed' : peers[0]?.state === 'answered' ? 'completed' : peers[0]?.state === 'needs_review' ? 'needs_review' : 'running'
    return {
      id: run.id, hubProjectId: run.hubProjectId, startedAt: run.startedAt, deadline: run.deadline,
      status, canComplete: hub && run.status === 'needs_review' && run.peers.every(peer => this.currentResult(state, run, peer)),
      manualReplyApproval: !hub && run.status === 'needs_review' && peers[0]?.state === 'needs_review' && !peers[0]?.manual && this.now() < run.deadline && this.host.projectAvailable(run.hubProjectId) && this.edge(state, run, peers[0]) ? manualApproval(run, peers[0]) : undefined,
      budget: hub ? run.budget : { ...run.budget, maxAttempts: 1 },
      attempts: hub ? run.attempts : peers.filter(peer => peer.state === 'claimed' || peer.state === 'answered').length,
      briefs: peers.map(peer => peer.brief),
      results: peers.flatMap(peer => peer.result === undefined ? [] : [{ projectId: peer.brief.projectId, text: peer.result, ...(peer.manual ? { kind: 'manual' as const, submittedAt: peer.manual.submittedAt } : {}) }]),
      activity: peers.map(peer => ({
        at: peer.changedAt, projectId: peer.brief.projectId, kind: peer.manual ? 'manual_reply' : peer.state, detail: peer.reason,
      })),
    }
  }

  private claimKey(run: StoredRun, peer: StoredPeer): string {
    return JSON.stringify([run.id, peer.brief.projectId])
  }

  private sharedEdge(state: State, run: StoredRun, peer: StoredPeer): CoordinationEdge | null {
    const projectId = peer.brief.projectId
    const edge = this.host.edge(run.hubProjectId, projectId)
    if (!edge || edge.id !== peer.edgeId) return null
    const outgoing = this.policy(state, run.hubProjectId, projectId, edge.id)
    const incoming = this.policy(state, projectId, run.hubProjectId, edge.id)
    return outgoing?.automation && outgoing.revision === peer.outgoingRevision &&
      incoming?.automation && incoming.revision === peer.incomingRevision ? edge : null
  }

  private edge(state: State, run: StoredRun, peer: StoredPeer): CoordinationEdge | null {
    const edge = this.sharedEdge(state, run, peer)
    return edge?.binding === peer.binding ? edge : null
  }

  private review(peer: StoredPeer, reason: string): void {
    peer.state = 'needs_review'
    peer.reason = reason
    peer.changedAt = this.now()
  }

  private updateStatus(run: StoredRun): void {
    if (run.status !== 'running') return
    if (this.now() >= run.deadline) run.status = 'expired'
    else if (run.peers.every(peer => peer.state === 'answered')) run.status = 'completed'
    else if (run.peers.every(peer => peer.state === 'answered' || peer.state === 'needs_review')) run.status = 'needs_review'
  }

  /** Synchronous claims are durable before invoking the optional reply path. */
  tick(): boolean {
    const state = readState(this.path)
    const before = JSON.stringify(state)
    const claims: Array<{ run: StoredRun; peer: StoredPeer; controller: AbortController }> = []
    for (const run of state.runs) {
      this.updateStatus(run)
      for (const peer of run.peers) {
        const edge = this.edge(state, run, peer)
        if (peer.state === 'claimed' && (run.status !== 'running' || !edge)) {
          this.inFlight.get(this.claimKey(run, peer))?.abort()
          this.review(peer, 'authorization_changed')
        }
        if (run.status !== 'running' || peer.state !== 'queued') continue
        if (!edge) this.review(peer, 'authorization_changed')
        else if (!this.adapter) this.review(peer, 'provider_unavailable')
        else if (edge.idle && !this.inFlight.size && !claims.length) {
          if (run.attempts >= run.budget.maxAttempts) {
            this.review(peer, 'budget_exhausted')
          } else {
            peer.state = 'claimed'
            peer.changedAt = this.now()
            run.attempts++
            claims.push({ run, peer, controller: new AbortController() })
          }
        }
      }
      this.updateStatus(run)
    }
    if (JSON.stringify(state) !== before) this.write(state)
    for (const { run, peer, controller } of claims) {
      this.inFlight.set(this.claimKey(run, peer), controller)
      void this.deliver(run, peer, controller).catch(() => { /* A durable claim remains for review on restart. */ })
    }
    return state.runs.some(run => run.status === 'running')
  }

  dispose(): void {
    for (const controller of this.inFlight.values()) controller.abort()
  }

  private async deliver(claim: StoredRun, claimedPeer: StoredPeer, controller: AbortController): Promise<void> {
    const key = this.claimKey(claim, claimedPeer)
    const timeout = setTimeout(() => controller.abort(), Math.max(1, claim.deadline - this.now()))
    try {
      let reply: string | undefined
      let unavailableBeforeDispatch = false
      try {
        const beforeDispatch = () => {
          const state = readState(this.path)
          const run = state.runs.find(item => item.id === claim.id)
          const peer = run?.peers.find(item => item.brief.projectId === claimedPeer.brief.projectId)
          if (!run || !peer || run.status !== 'running' || peer.state !== 'claimed' ||
              controller.signal.aborted || this.now() >= run.deadline || !this.edge(state, run, peer)?.idle) {
            throw new Error(COORDINATION_UNAVAILABLE)
          }
        }
        beforeDispatch()
        const result = await isolatedAttempt(this.adapter!, claimedPeer.brief, controller.signal, {
          binding: claimedPeer.binding, deadline: claim.deadline, beforeDispatch,
        })
        if (result.trim() && Buffer.byteLength(result) <= MAX_MESSAGE_BYTES) reply = result
      } catch (error) {
        // The adapter reserves this code for refusal before sending a request.
        unavailableBeforeDispatch = error instanceof Error && error.message === 'COORDINATION_MANUAL_REQUIRED'
      }
      const state = readState(this.path)
      const run = state.runs.find(item => item.id === claim.id)
      const peer = run?.peers.find(item => item.brief.projectId === claimedPeer.brief.projectId)
      if (!run || !peer || peer.state !== 'claimed' || run.status !== 'running') return
      if (!this.edge(state, run, peer)) this.review(peer, 'authorization_changed')
      else if (unavailableBeforeDispatch) this.review(peer, 'provider_unavailable')
      else if (controller.signal.aborted || this.now() >= run.deadline || reply === undefined) this.review(peer, 'delivery_unconfirmed')
      else {
        peer.state = 'answered'
        peer.changedAt = this.now()
        peer.result = reply
      }
      this.updateStatus(run)
      this.write(state)
    } finally {
      clearTimeout(timeout)
      this.inFlight.delete(key)
    }
  }
}
