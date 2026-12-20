import { beforeEach, describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { AgentTeam, TeamWorker, WorkerStats } from '@craft-agent/shared/teams'
import type { HandlerFn, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { describeWorkerUserChange, registerTeamsHandlers, sanitizeWorkerUserUpdate, type TeamsWorkersApi } from './teams'

const LIMITS = { name: 80, scope: 500, instructions: 8000 }
const ctx = { clientId: 'c1', workspaceId: 'ws-1', webContentsId: 1 } as never

function worker(id: string, owner: string, extra: Partial<TeamWorker> = {}): TeamWorker {
  return {
    id, owner, name: id, status: 'active', scope: 'scope', permissionMode: 'ask', sources: [], returns: 'data',
    createdAt: '2026-01-01T00:00:00Z', changes: [], instructions: 'do it', revision: `rev-${id}`, path: `/x/${id}.md`, ...extra,
  }
}

const TEAM = {
  slug: 'team-a', name: 'Team A', lead: 'lead', charter: '', path: '/x', description: '',
  profiles: [
    { id: 'lead', name: 'Lead', role: 'lead', llmConnection: 'conn', model: 'big', skills: [], sources: [], instructions: '', path: '' },
    { id: 'member-1', name: 'M1', role: 'dev', llmConnection: 'conn', model: 'big', skills: [], sources: [], instructions: '', path: '' },
    { id: 'member-2', name: 'M2', role: 'dev', skills: [], sources: [], instructions: '', path: '' },
  ],
  workers: { enabled: true, model: { mode: 'auto' }, maxPermissionMode: 'guarded', maxPerMember: 5, maxConcurrentPerMember: 3, maxConcurrentPerTeam: 8 },
} as unknown as AgentTeam

describe('worker RPCs', () => {
  let handlers: Map<string, HandlerFn>
  let pushes: unknown[][]
  let stops: Array<unknown[]>
  let calls: { update: unknown[][]; delete: unknown[][] }
  let storeWorkers: Record<string, TeamWorker[]>
  let api: Partial<TeamsWorkersApi>

  beforeEach(() => {
    handlers = new Map()
    pushes = []
    stops = []
    calls = { update: [], delete: [] }
    storeWorkers = {
      'member-1': [worker('fmt', 'member-1'), worker('old', 'member-1', { status: 'archived' })],
      orphan: [worker('lost', 'orphan')],
    }
    const server = {
      handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) },
      push(...args: unknown[]) { pushes.push(args) },
    } as unknown as RpcServer
    const deps = {
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      sessionManager: {
        stopTeamSessions: () => 0,
        countRunningWorkerTasks: (_ws: string, _t: string, member?: string, id?: string) => (member === 'member-1' && id === 'fmt' ? 2 : 0),
        stopWorkerTasks: (...args: unknown[]) => { stops.push(args); return 1 },
      },
    } as unknown as HandlerDeps
    api = {
      loadTeam: (_root, slug) => (slug === 'team-a' ? TEAM : null),
      listTeamWorkers: () => ({ byMember: storeWorkers, issues: ['bad.md: unreadable'] }),
      readWorkerStats: (_r, _t, member) => ({ stats: (member === 'member-1' ? { fmt: { useCount: 3, outcomes: { pass: 1, fail: 0, partial: 0, unstructured: 0 }, verdicts: { accepted: 0, reworked: 0, discarded: 0 }, costUsd: 0.1, costUnknownTasks: 0 } } : {}) as Record<string, WorkerStats>, corrupt: false }),
      updateWorker: (...args) => { calls.update.push(args as unknown[]); return worker('fmt', 'member-1', { revision: 'new-rev' }) },
      deleteWorker: (...args) => { calls.delete.push(args as unknown[]) },
      checkTier: (_r, _team, member) => (member.model === 'big'
        ? { ok: true, workerModel: { connection: 'conn', model: 'small', tier: 'fast' } }
        : { ok: false, reason: 'member-tier-unknown', message: 'unknown' }),
    }
    registerTeamsHandlers(server, deps, id => (id === 'ws-1' ? { id: 'ws-1', rootPath: '/tmp/ws-1-nonexistent' } : null), api)
  })

  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args) as Promise<any>

  it('lists every member with stats, running counts, tier and orphan folders', async () => {
    const info = await call(RPC_CHANNELS.teams.LIST_WORKERS, 'ws-1', 'team-a')
    expect(info.teamSlug).toBe('team-a')
    expect(info.config.enabled).toBe(true)
    expect(info.issues).toEqual(['bad.md: unreadable'])
    expect(info.members.map((m: any) => m.memberId)).toEqual(['member-1', 'member-2', 'orphan'])
    const m1 = info.members[0]
    expect(m1.tier.ok).toBe(true)
    expect(m1.workers[0]).toMatchObject({ id: 'fmt', running: 2, stats: { useCount: 3 } })
    expect(m1.workers[1].running).toBe(0)
    expect(info.members[1].tier.ok).toBe(false)
    expect(info.members[2].tier.message).toContain('no longer exists')
  })

  it('answers unknown workspaces and teams without throwing', async () => {
    expect((await call(RPC_CHANNELS.teams.LIST_WORKERS, 'ws-x', 'team-a')).issues[0]).toContain('Workspace not found')
    expect((await call(RPC_CHANNELS.teams.LIST_WORKERS, 'ws-1', 'nope')).issues[0]).toContain('Team not found')
  })

  it('saves a user edit with a by:user change entry and drops fields a client must not set', async () => {
    const result = await call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt',
      { scope: 'Wider scope', owner: 'attacker', id: 'x', createdAt: 'now', changes: [], revision: 'zzz', path: '/etc/passwd' }, 'rev-fmt')
    expect(result).toEqual({ success: true, revision: 'new-rev' })
    const [, team, member, id, revision, patch, change] = calls.update[0]!
    expect([team, member, id, revision]).toEqual(['team-a', 'member-1', 'fmt', 'rev-fmt'])
    expect(patch).toEqual({ scope: 'Wider scope' })
    expect(change).toEqual({ by: 'user', note: 'edited in settings: scope' })
    expect(pushes.some(p => p[0] === RPC_CHANNELS.teams.CHANGED)).toBe(true)
    expect(stops).toEqual([])
  })

  it('stops running tasks when the user archives; restoring stops nothing', async () => {
    await call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt', { status: 'archived' }, 'r')
    expect(stops).toEqual([['ws-1', 'team-a', 'member-1', 'fmt', 'the worker was archived']])
    expect(calls.update[0]![6]).toEqual({ by: 'user', note: 'archived in settings' })
    stops.length = 0
    await call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'old', { status: 'active' }, 'r')
    expect(stops).toEqual([])
    expect(calls.update[1]![6]).toEqual({ by: 'user', note: 'restored in settings' })
  })

  it('refuses bad input and storage errors as { success: false } without changing anything', async () => {
    const bad = [
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt', { scope: 'x'.repeat(501) }, 'r'),
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt', { permissionMode: 'root' }, 'r'),
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt', {}, 'r'),
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt', { scope: 'x' }, ''),
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', '../other', 'fmt', { scope: 'x' }, 'r'),
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', '../../x', { scope: 'x' }, 'r'),
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-x', 'team-a', 'member-1', 'fmt', { scope: 'x' }, 'r'),
      call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'nope', 'member-1', 'fmt', { scope: 'x' }, 'r'),
    ]
    for (const r of await Promise.all(bad)) expect(r.success).toBe(false)
    expect(calls.update).toEqual([])

    api.updateWorker = () => { throw new Error('Changed on disk; reload and try again.') }
    const stale = await call(RPC_CHANNELS.teams.SAVE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt', { scope: 'x' }, 'old')
    expect(stale).toEqual({ success: false, error: 'Changed on disk; reload and try again.', errorCode: 'workerOperationFailed' })
  })

  it('deletes a worker after stopping its tasks, and refuses a path-like id', async () => {
    expect(await call(RPC_CHANNELS.teams.DELETE_WORKER, 'ws-1', 'team-a', 'member-1', 'fmt')).toEqual({ success: true })
    expect(stops).toEqual([['ws-1', 'team-a', 'member-1', 'fmt', 'the worker was deleted']])
    expect(calls.delete[0]).toEqual(['/tmp/ws-1-nonexistent', 'team-a', 'member-1', 'fmt'])
    const bad = await call(RPC_CHANNELS.teams.DELETE_WORKER, 'ws-1', 'team-a', 'member-1', '../x')
    expect(bad.success).toBe(false)
    expect(calls.delete).toHaveLength(1)
  })

  it('prunes by archiving with a "pruned" entry, skipping already archived ones', async () => {
    const result = await call(RPC_CHANNELS.teams.PRUNE_WORKERS, 'ws-1', 'team-a',
      [{ memberId: 'member-1', workerId: 'fmt' }, { memberId: 'member-1', workerId: 'old' }], { delete: false })
    expect(result).toEqual({ success: true, archived: 1, deleted: 0 })
    expect(calls.update).toHaveLength(1)
    expect(calls.update[0]![5]).toEqual({ status: 'archived' })
    expect(calls.update[0]![6]).toEqual({ by: 'user', note: 'pruned' })
    expect(pushes.length).toBe(1)
  })

  it('prunes permanently and reports partial failures', async () => {
    let n = 0
    api.deleteWorker = () => { if (++n === 2) throw new Error('boom') }
    const result = await call(RPC_CHANNELS.teams.PRUNE_WORKERS, 'ws-1', 'team-a',
      [{ memberId: 'member-1', workerId: 'fmt' }, { memberId: 'orphan', workerId: 'lost' }], { delete: true })
    expect(result.success).toBe(false)
    expect(result.deleted).toBe(1)
    expect(result.error).toContain('orphan/lost: boom')
  })

  it('refuses a malformed prune list', async () => {
    const r1 = await call(RPC_CHANNELS.teams.PRUNE_WORKERS, 'ws-1', 'team-a', [{ memberId: '../x', workerId: 'a' }], { delete: true })
    expect(r1).toMatchObject({ success: false, archived: 0, deleted: 0 })
    const r2 = await call(RPC_CHANNELS.teams.PRUNE_WORKERS, 'ws-1', 'team-a', 'all', { delete: true })
    expect(r2.success).toBe(false)
    expect(calls.delete).toEqual([])
  })
})

describe('sanitizeWorkerUserUpdate', () => {
  it('keeps only known fields and trims', () => {
    const r = sanitizeWorkerUserUpdate({ name: ' N ', sources: ['a', ' a ', ''], owner: 'x' }, LIMITS)
    expect(r.patch).toEqual({ name: 'N', sources: ['a'] })
  })
  it('refuses empty, oversized and wrong-typed fields', () => {
    expect(sanitizeWorkerUserUpdate(null, LIMITS).error).toBeDefined()
    expect(sanitizeWorkerUserUpdate({ name: '  ' }, LIMITS).error).toContain("can't be empty")
    expect(sanitizeWorkerUserUpdate({ instructions: 'x'.repeat(8001) }, LIMITS).error).toContain('too long')
    expect(sanitizeWorkerUserUpdate({ sources: 'a' }, LIMITS).error).toContain('list')
    expect(sanitizeWorkerUserUpdate({ returns: 'x' }, LIMITS).error).toContain('returns')
    expect(sanitizeWorkerUserUpdate({ status: 'deleted' }, LIMITS).error).toContain('status')
    expect(sanitizeWorkerUserUpdate({ owner: 'x' }, LIMITS).error).toBe('Nothing to change')
  })
  it('describes the change', () => {
    expect(describeWorkerUserChange({ scope: 's', instructions: 'i' })).toBe('edited in settings: scope, instructions')
    expect(describeWorkerUserChange({ status: 'archived' })).toBe('archived in settings')
  })
})
