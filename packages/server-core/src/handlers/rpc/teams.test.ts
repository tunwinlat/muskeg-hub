import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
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
