import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { addProfile, saveTeam } from '@craft-agent/shared/teams'
import type { HandlerFn, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { registerTeamsHandlers } from './teams'

// #23: deleting a team stops its sessions that are still working (SessionManager.stopTeamSessions).
describe('teams:deleteTeam', () => {
  let root: string
  let stopCalls: Array<[string, string]>
  let workerStops: unknown[][]
  let deleteProfile: HandlerFn
  let deleteTeam: HandlerFn

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rpc-teams-'))
    stopCalls = []
    workerStops = []
    const handlers = new Map<string, HandlerFn>()
    const server = {
      handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) },
      push() {},
      async invokeClient() { return undefined },
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    } as unknown as RpcServer
    const deps = {
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      sessionManager: {
        stopTeamSessions: (workspaceId: string, teamSlug: string) => { stopCalls.push([workspaceId, teamSlug]); return 1 },
        stopWorkerTasks: (...args: unknown[]) => { workerStops.push(args); return 1 },
      },
    } as unknown as HandlerDeps
    // Hermetic: a workspace lookup of our own, never the config
    registerTeamsHandlers(server, deps, id => (id === 'ws-1' ? { id: 'ws-1', rootPath: root } : null))
    deleteTeam = handlers.get(RPC_CHANNELS.teams.DELETE_TEAM)!
    deleteProfile = handlers.get(RPC_CHANNELS.teams.DELETE_PROFILE)!
  })

  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const ctx = { clientId: 'c1', workspaceId: 'ws-1', webContentsId: 1 } as never

  it('stops the deleted team\'s sessions after the team is deleted', async () => {
    saveTeam(root, 'field-research', { name: 'Field Research' })
    const result = await deleteTeam(ctx, 'ws-1', 'field-research')

    expect(result).toEqual({ success: true })
    expect(existsSync(join(root, 'teams', 'field-research'))).toBe(false)
    expect(stopCalls).toEqual([['ws-1', 'field-research']])
  })

  it('sends the stable code and parameters of a failure next to its English text (#39)', async () => {
    const result = await deleteTeam(ctx, 'ws-1', 'no-such-team') as { success: boolean; error?: string; errorCode?: string; errorParams?: Record<string, string> }
    expect(result).toEqual({ success: false, error: 'Team "no-such-team" not found', errorCode: 'teamNotFound', errorParams: { slug: 'no-such-team' } })
    // A failure without a code stays English-only: no errorCode key at all
    const unknownWorkspace = await deleteTeam(ctx, 'ws-unknown', 'x') as Record<string, unknown>
    expect(unknownWorkspace.success).toBe(false)
    expect('errorCode' in unknownWorkspace).toBe(false)
  })

  it('stops nothing when the delete fails (unknown team or workspace)', async () => {
    expect((await deleteTeam(ctx, 'ws-1', 'no-such-team') as { success: boolean }).success).toBe(false)
    expect((await deleteTeam(ctx, 'ws-unknown', 'field-research') as { success: boolean }).success).toBe(false)
    expect(stopCalls).toEqual([])
  })

  it('stops the worker tasks of every member of a deleted team', async () => {
    saveTeam(root, 'field-research', { name: 'Field Research' })
    addProfile(root, 'field-research', { id: 'analyst', name: 'Analyst', role: 'analysis' })
    await deleteTeam(ctx, 'ws-1', 'field-research')
    expect(workerStops).toContainEqual(['ws-1', 'field-research', 'analyst', undefined, 'its team was deleted'])
  })

  it('stops a removed member\'s worker tasks, and nothing when the removal fails', async () => {
    saveTeam(root, 'field-research', { name: 'Field Research' })
    addProfile(root, 'field-research', { id: 'chief-analyst', name: 'Chief', role: 'lead' })
    addProfile(root, 'field-research', { id: 'analyst', name: 'Analyst', role: 'analysis' })
    saveTeam(root, 'field-research', { lead: 'chief-analyst' })
    expect((await deleteProfile(ctx, 'ws-1', 'field-research', 'no-such-member') as { success: boolean }).success).toBe(false)
    expect(workerStops).toEqual([])
    expect((await deleteProfile(ctx, 'ws-1', 'field-research', 'analyst') as { success: boolean }).success).toBe(true)
    expect(workerStops).toEqual([['ws-1', 'field-research', 'analyst', undefined, 'its owner was removed']])
  })
})

// #39: a client bound to one workspace acts on that workspace; field types are checked.
describe('teams RPC workspace scope and field types', () => {
  let rootA: string
  let rootB: string
  let handlers: Map<string, HandlerFn>
  let pushes: unknown[][]

  beforeEach(() => {
    rootA = mkdtempSync(join(tmpdir(), 'rpc-teams-a-'))
    rootB = mkdtempSync(join(tmpdir(), 'rpc-teams-b-'))
    handlers = new Map()
    pushes = []
    const server = {
      handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) },
      push(...args: unknown[]) { pushes.push(args) },
      async invokeClient() { return undefined },
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    } as unknown as RpcServer
    const deps = {
      platform: { logger: { info() {}, warn() {}, error() {}, debug() {} } },
      sessionManager: { stopTeamSessions: () => 0, stopWorkerTasks: () => 0 },
    } as unknown as HandlerDeps
    const workspaces: Record<string, { id: string; rootPath: string }> = {
      'ws-a': { id: 'ws-a', rootPath: rootA },
      'ws-b': { id: 'ws-b', rootPath: rootB },
      'Workspace A': { id: 'ws-a', rootPath: rootA },
    }
    registerTeamsHandlers(server, deps, id => workspaces[id] ?? null)
  })

  afterEach(() => {
    rmSync(rootA, { recursive: true, force: true })
    rmSync(rootB, { recursive: true, force: true })
  })

  const ctxA = { clientId: 'c1', workspaceId: 'ws-a', webContentsId: 1 } as never
  const unbound = { clientId: 'c2', workspaceId: null, webContentsId: null } as never
  const call = (channel: string, ctx: never, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args)

  it('refuses to write another workspace\'s teams, and writes nothing', async () => {
    const result = await call(RPC_CHANNELS.teams.SAVE_TEAM, ctxA, 'ws-b', 'sneaky', { name: 'Sneaky' })
    expect((result as { success: boolean }).success).toBe(false)
    expect(existsSync(join(rootB, 'teams', 'sneaky'))).toBe(false)
    expect(existsSync(join(rootA, 'teams', 'sneaky'))).toBe(false)
    expect(pushes).toEqual([])
  })

  it('refuses to read another workspace\'s teams and setup info (the check, not an empty fixture, is what answers)', async () => {
    saveTeam(rootB, 'secret', { name: 'Secret' })
    mkdirSync(join(rootB, 'skills', 'secret-skill'), { recursive: true })
    writeFileSync(join(rootB, 'skills', 'secret-skill', 'SKILL.md'), '---\nname: Secret Skill\ndescription: only in workspace B\n---\nBody\n')
    // Controls: a client bound to B does see them, so the refusals below are not vacuous
    const own = { clientId: 'c3', workspaceId: 'ws-b', webContentsId: 3 } as never
    expect((await call(RPC_CHANNELS.teams.LIST, own, 'ws-b') as Array<{ slug: string }>).map(t => t.slug)).toEqual(['secret'])
    expect((await call(RPC_CHANNELS.teams.SETUP_INFO, own, 'ws-b') as { skills: Array<{ slug: string }> }).skills.map(s => s.slug)).toContain('secret-skill')
    // A client bound to A asking for B gets nothing, whether it names B by id or by a name that isn't its own
    expect(await call(RPC_CHANNELS.teams.LIST, ctxA, 'ws-b')).toEqual([])
    const setup = await call(RPC_CHANNELS.teams.SETUP_INFO, ctxA, 'ws-b') as { sources: unknown[]; skills: unknown[] }
    expect(setup.skills).toEqual([])
    expect(setup.sources).toEqual([])
    // And never A's own data in place of B's: the answer is the same empty one as for an unknown workspace
    expect(await call(RPC_CHANNELS.teams.SETUP_INFO, ctxA, 'ws-b')).toEqual(await call(RPC_CHANNELS.teams.SETUP_INFO, ctxA, 'ws-missing'))
  })

  it('acts on the bound workspace when the name or id of the same workspace is given', async () => {
    expect(await call(RPC_CHANNELS.teams.SAVE_TEAM, ctxA, 'Workspace A', 'mine', { name: 'Mine' })).toEqual({ success: true })
    expect(await call(RPC_CHANNELS.teams.SAVE_TEAM, ctxA, 'ws-a', 'mine2', { name: 'Mine 2' })).toEqual({ success: true })
    expect(existsSync(join(rootA, 'teams', 'mine'))).toBe(true)
    expect(existsSync(join(rootA, 'teams', 'mine2'))).toBe(true)
  })

  it('a bound client that names no workspace acts on its own', async () => {
    saveTeam(rootA, 'mine', { name: 'Mine' })
    const teams = await call(RPC_CHANNELS.teams.LIST, ctxA, undefined) as Array<{ slug: string }>
    expect(teams.map(t => t.slug)).toEqual(['mine'])
  })

  it('a client not bound to a workspace uses the one it names', async () => {
    expect(await call(RPC_CHANNELS.teams.SAVE_TEAM, unbound, 'ws-b', 'new', { name: 'New' })).toEqual({ success: true })
    expect(existsSync(join(rootB, 'teams', 'new'))).toBe(true)
  })

  it('worker RPCs are scoped the same way', async () => {
    saveTeam(rootB, 'secret', { name: 'Secret' })
    const info = await call(RPC_CHANNELS.teams.LIST_WORKERS, ctxA, 'ws-b', 'secret') as { issues: string[]; members: unknown[] }
    expect(info.members).toEqual([])
    expect(info.issues[0]).toContain('Workspace not found')
    const pruned = await call(RPC_CHANNELS.teams.PRUNE_WORKERS, ctxA, 'ws-b', 'secret', [], { delete: true }) as { success: boolean }
    expect(pruned.success).toBe(false)
  })

  it('refuses wrong field types with an error, and the team stays loadable', async () => {
    saveTeam(rootA, 'mine', { name: 'Mine' })
    for (const bad of [{ name: {} }, { description: ['x'] }, { charter: 5 }]) {
      const r = await call(RPC_CHANNELS.teams.SAVE_TEAM, ctxA, 'ws-a', 'mine', bad) as { success: boolean; error?: string }
      expect(r.success).toBe(false)
      expect(r.error).toMatch(/must be text/)
    }
    const added = await call(RPC_CHANNELS.teams.ADD_PROFILE, ctxA, 'ws-a', 'mine', { name: 'A', role: 'b', sources: 'x' }) as { success: boolean; error?: string }
    expect(added.success).toBe(false)
    expect(added.error).toMatch(/list of text values/)
    const saved = await call(RPC_CHANNELS.teams.SAVE_PROFILE, ctxA, 'ws-a', 'mine', 'nobody', 'not an object') as { success: boolean }
    expect(saved.success).toBe(false)
    const teams = await call(RPC_CHANNELS.teams.LIST, ctxA, 'ws-a') as Array<{ name: string; issues?: string[] }>
    expect(teams[0]!.name).toBe('Mine')
    // No "missing name" (what a `name: {}` written as a YAML map used to cause)
    expect((teams[0]!.issues ?? []).filter(i => i.includes('name'))).toEqual([])
  })

  it('a successful mutation pushes teams:changed once, with the fresh list', async () => {
    await call(RPC_CHANNELS.teams.SAVE_TEAM, ctxA, 'ws-a', 'mine', { name: 'Mine' })
    expect(pushes.length).toBe(1)
    expect(pushes[0]![0]).toBe(RPC_CHANNELS.teams.CHANGED)
    expect((pushes[0]![3] as Array<{ slug: string }>).map(t => t.slug)).toEqual(['mine'])
    await call(RPC_CHANNELS.teams.SAVE_TEAM, ctxA, 'ws-a', 'mine', { name: 'Renamed' })
    expect((pushes[1]![3] as Array<{ name: string }>)[0]!.name).toBe('Renamed')
  })
})
