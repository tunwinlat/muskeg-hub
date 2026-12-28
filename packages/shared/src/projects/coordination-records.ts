import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../utils/files.ts'
import { readTextNoFollow } from './safe-file.ts'
import type { CoordinationContract, CoordinationContractDraft, CoordinationTask, ReviewedPeer } from './coordination-contract.ts'
import {
  COORDINATION_CONFLICT, COORDINATION_INVALID, COORDINATION_UNAVAILABLE, coordinationId,
  type CoordinationHost, type CoordinationRunStore,
} from './coordination-run-store.ts'

const MAX_BYTES = 4 * 1024 * 1024
const LIMIT = 100
const MAX_CONTRACT_BYTES = 16000

interface ContractGrant { projectId: string; revision: string }
interface StoredContract extends CoordinationContractDraft { grants: ContractGrant[] }
interface Records { version: 1; tasks: CoordinationTask[]; contracts: StoredContract[] }

function textWithin(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= maxBytes
}

function validTask(task: CoordinationTask): boolean {
  return !!task && [task.id, task.runId, task.ownerProjectId].every(coordinationId) &&
    textWithin(task.title, 400) && (task.status === 'open' || task.status === 'done') &&
    Array.isArray(task.dependsOnTaskIds) && task.dependsOnTaskIds.length <= 20 &&
    task.dependsOnTaskIds.every(coordinationId) && new Set(task.dependsOnTaskIds).size === task.dependsOnTaskIds.length
}

function validDraft(draft: CoordinationContractDraft): boolean {
  return !!draft && [draft.id, draft.version, draft.fromProjectId].every(coordinationId) &&
    textWithin(draft.text, MAX_CONTRACT_BYTES)
}

export class CoordinationRecords {
  private readonly path: string

  constructor(
    private readonly directory: string,
    private readonly runs: CoordinationRunStore,
    private readonly host: CoordinationHost,
  ) {
    this.path = join(directory, 'project-coordination-records.json')
  }

  private requireProject(projectId: string): void {
    if (!coordinationId(projectId) || !this.host.projectAvailable(projectId)) throw new Error(COORDINATION_UNAVAILABLE)
  }

  private read(): Records {
    const result = readTextNoFollow(this.path, MAX_BYTES)
    if (result.problem || result.truncated) throw new Error(COORDINATION_UNAVAILABLE)
    if (result.text === null) return { version: 1, tasks: [], contracts: [] }
    try {
      const state: Records = JSON.parse(result.text)
      if (state.version !== 1 || !Array.isArray(state.tasks) || state.tasks.length > LIMIT ||
          !state.tasks.every(validTask) || !Array.isArray(state.contracts) || state.contracts.length > LIMIT) throw new Error()
      for (const record of state.contracts) {
        if (!validDraft(record) || !Array.isArray(record.grants) || record.grants.length > 8 ||
            !record.grants.every(grant => grant && coordinationId(grant.projectId) && coordinationId(grant.revision))) throw new Error()
      }
      return state
    } catch {
      throw new Error(COORDINATION_UNAVAILABLE)
    }
  }

  private write(state: Records): void {
    const text = JSON.stringify(state)
    if (state.tasks.length > LIMIT || state.contracts.length > LIMIT ||
        Buffer.byteLength(text) > MAX_BYTES) throw new Error(COORDINATION_UNAVAILABLE)
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    atomicWriteFileSync(this.path, text, { mode: 0o600 })
  }

  tasks(projectId: string): CoordinationTask[] {
    this.requireProject(projectId)
    const { tasks } = this.read()
    const audiences = this.runs.taskAudiences(new Set(tasks.map(task => task.runId)))
    const visible = tasks.filter(task => {
      const audience = audiences.get(task.runId)
      return audience?.includes(task.ownerProjectId) && (audience[0] === projectId || task.ownerProjectId === projectId)
    })
    const ids = new Set(visible.map(task => task.id))
    return visible.map(task => ({ ...task, dependsOnTaskIds: task.dependsOnTaskIds.filter(id => ids.has(id)) }))
  }

  setTask(projectId: string, task: CoordinationTask): void {
    this.requireProject(projectId)
    if (!validTask(task)) throw new Error(COORDINATION_INVALID)
    const audience = this.runs.taskAudience(task.runId)
    if (!audience?.includes(task.ownerProjectId) || !audience.includes(projectId)) throw new Error(COORDINATION_UNAVAILABLE)
    const state = this.read()
    const prior = state.tasks.find(item => item.id === task.id)
    if (prior && prior.runId !== task.runId) throw new Error(COORDINATION_CONFLICT)
    const isHub = audience[0] === projectId
    if (!isHub && (!prior || prior.ownerProjectId !== projectId || task.ownerProjectId !== projectId)) {
      throw new Error(COORDINATION_UNAVAILABLE)
    }
    const authorizedTask = isHub ? task : { ...prior!, status: task.status }
    const { id, runId, ownerProjectId, title, dependsOnTaskIds, status } = authorizedTask
    const next = { id, runId, ownerProjectId, title, dependsOnTaskIds, status }
    const otherTasks = state.tasks.filter(item => item.id !== id)
    const runTasks = new Map(otherTasks.filter(item => item.runId === runId).map(item => [item.id, item]))
    const visited = new Set<string>()
    const visiting = [id]
    const visit = (dependencyId: string): void => {
      if (visiting.includes(dependencyId)) throw new Error(COORDINATION_INVALID)
      if (visited.has(dependencyId)) return
      const dependency = runTasks.get(dependencyId)
      if (!dependency || !audience.includes(dependency.ownerProjectId)) throw new Error(COORDINATION_UNAVAILABLE)
      visiting.push(dependencyId)
      for (const child of dependency.dependsOnTaskIds) visit(child)
      visiting.pop()
      visited.add(dependencyId)
    }
    for (const dependencyId of dependsOnTaskIds) visit(dependencyId)
    if (status === 'done' && [...visited].some(dependencyId => runTasks.get(dependencyId)?.status !== 'done')) {
      throw new Error(COORDINATION_CONFLICT)
    }
    if (status === 'open' && otherTasks.some(item => item.runId === runId && item.status === 'done' && item.dependsOnTaskIds.includes(id))) {
      throw new Error(COORDINATION_CONFLICT)
    }
    const audiences = this.runs.taskAudiences(new Set(otherTasks.map(item => item.runId)))
    state.tasks = [...otherTasks.filter(item => audiences.has(item.runId)), next]
    this.write(state)
  }

  contracts(projectId: string): CoordinationContract[] {
    this.requireProject(projectId)
    const checkedGrants = new Map<string, string | null>()
    const activeGrant = (from: string, to: string) => {
      const pair = JSON.stringify([from, to])
      if (!checkedGrants.has(pair)) checkedGrants.set(pair, this.runs.contractGrant(from, to))
      return checkedGrants.get(pair)
    }
    return this.read().contracts.flatMap(({ grants, ...draft }) => {
      const author = draft.fromProjectId === projectId
      const approvedRecipientIds = grants
        .filter(grant => (author || grant.projectId === projectId) &&
          activeGrant(draft.fromProjectId, grant.projectId) === grant.revision)
        .map(grant => grant.projectId)
      return author || approvedRecipientIds.length ? [{ ...draft, approvedRecipientIds }] : []
    })
  }

  draftContract(draft: CoordinationContractDraft): void {
    if (!validDraft(draft)) throw new Error(COORDINATION_INVALID)
    this.requireProject(draft.fromProjectId)
    const state = this.read()
    const { id, version, fromProjectId, text } = draft
    const prior = state.contracts.find(item => item.fromProjectId === fromProjectId && item.id === id && item.version === version)
    if (prior) {
      if (prior.text !== text) throw new Error(COORDINATION_CONFLICT)
      return
    }
    state.contracts.push({ id, version, fromProjectId, text, grants: [] })
    this.write(state)
  }

  approveContract(projectId: string, id: string, version: string, exactText: string, recipients: ReviewedPeer[]): void {
    this.requireProject(projectId)
    if (![id, version].every(coordinationId) || !textWithin(exactText, MAX_CONTRACT_BYTES) ||
        !Array.isArray(recipients) || recipients.length < 1 || recipients.length > 8 ||
        !recipients.every(peer => peer && coordinationId(peer.projectId) && coordinationId(peer.approval)) ||
        new Set(recipients.map(peer => peer.projectId)).size !== recipients.length) {
      throw new Error(COORDINATION_INVALID)
    }
    const state = this.read()
    const record = state.contracts.find(item => item.fromProjectId === projectId && item.id === id && item.version === version)
    if (!record || record.text !== exactText) throw new Error(COORDINATION_CONFLICT)
    record.grants = recipients.map(recipient => {
      const revision = this.runs.contractGrant(projectId, recipient.projectId)
      if (!revision) throw new Error(COORDINATION_UNAVAILABLE)
      if (revision !== recipient.approval) throw new Error(COORDINATION_CONFLICT)
      return { projectId: recipient.projectId, revision }
    })
    this.write(state)
  }
}
