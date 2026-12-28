import { afterAll, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerFn, RpcServer } from '../transport/types'
import type { HandlerDeps } from '../handlers/handler-deps'

const root = mkdtempSync(join(tmpdir(), 'project-links-'))
process.env.CRAFT_CONFIG_DIR = root
afterAll(() => rmSync(root, { recursive: true, force: true }))
const { addWorkspace, saveConfig } = await import('@craft-agent/shared/config')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { registerProjectsHandlers } = await import('../handlers/rpc/projects')
saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: root, resourcesPath: root, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])

it('scopes link RPCs, checks busy endpoints and cleans up deletion', async () => {
  const workspace = addWorkspace({ name: 'test', rootPath: join(root, 'workspace') })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const handlers = new Map<string, HandlerFn>()
  const server = { handle(channel: string, fn: HandlerFn) { handlers.set(channel, fn) }, push() {} } as unknown as RpcServer
  registerProjectsHandlers(server, { sessionManager: manager, platform } as unknown as HandlerDeps)
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ clientId: 'c', workspaceId: workspace.id, webContentsId: null }, ...args)
  const p = RPC_CHANNELS.projects
  await expect(call(p.COORDINATION_GET, 'other', 'project')).rejects.toThrow('Workspace unavailable')
  await expect(call(p.COORDINATION_GET, workspace.id, 'project')).rejects.toThrow('COORDINATION_UNAVAILABLE')
  const seam = manager as unknown as { coordinationApi?: { get(workspaceId: string, projectId: string): Promise<unknown> } }
  const originalApi = seam.coordinationApi
  let received: unknown[] = []
  seam.coordinationApi = { async get(...args) { received = args; return { projectId: args[1] } } }
  await expect(call(p.COORDINATION_GET, 'other', 'project')).rejects.toThrow('Workspace unavailable')
  expect(received).toEqual([])
  expect(await call(p.COORDINATION_GET, workspace.id, 'project')).toEqual({ projectId: 'project' })
  expect(received).toEqual([workspace.id, 'project'])
  seam.coordinationApi = { async get() { throw new Error('private runtime detail') } }
  await expect(call(p.COORDINATION_GET, workspace.id, 'project')).rejects.toThrow('COORDINATION_UNAVAILABLE')
  seam.coordinationApi = originalApi
  const a = await call(p.CREATE, workspace.id, { name: 'Alpha' })
  const b = await call(p.CREATE, workspace.id, { name: 'Beta' })
  const c = await call(p.CREATE, workspace.id, { name: 'Gamma' })
  const aa = await call(p.SET_MODE, workspace.id, a.slug, 'orchestration')
  const bb = await call(p.SET_MODE, workspace.id, b.slug, 'orchestration')
  await call(p.SET_MODE, workspace.id, c.slug, 'orchestration')
  await expect(call(p.GET_LINKS, 'other', a.id)).rejects.toThrow('Workspace unavailable')
  await expect(call(p.SET_LINK, workspace.id, a.id, a.id, true)).rejects.toThrow('PROJECT_LINK_INVALID')
  const runtime = manager as unknown as { sessions: Map<string, any>; projectWakeBudget: Map<string, number>; takeProjectLinkMessages(session: any): string | null; refuseCrossProjectOrchestratorMessage(sender: any, target: any): void }
  const managed = runtime.sessions.get(aa.orchestratorSessionId)!
  managed.isProcessing = true
  await expect(call(p.SET_LINK, workspace.id, a.id, b.id, true)).rejects.toThrow('PROJECT_LINK_BUSY')
  managed.isProcessing = false
  const release = manager.beginProjectLinkLifecycle(workspace.id)
  await expect(call(p.SET_LINK, workspace.id, a.id, b.id, true)).rejects.toThrow('PROJECT_LINK_BUSY')
  release()
  const result = await call(p.SET_LINK, workspace.id, a.id, b.id, true)
  await call(p.SET_LINK, workspace.id, a.id, c.id, true)
  for (const [fromProjectId, toProjectId] of [[a.id, b.id], [b.id, a.id]]) {
    await call(p.COORDINATION_SETPOLICY, workspace.id, { fromProjectId, toProjectId, automation: true, contract: false })
  }
  const approved = await call(p.COORDINATION_GET, workspace.id, a.id)
  const unavailable = await call(p.COORDINATION_START, workspace.id, {
    requestId: 'no-provider', hubProjectId: a.id, briefs: [{ ...approved.runApprovals[0], text: 'brief' }],
  })
  expect(unavailable.status).toBe('needs_review')
  expect(unavailable.activity[0].detail).toBe('provider_unavailable')
  expect((await call(p.GET_LINKS, workspace.id, b.id)).projects).toContainEqual({ projectId: c.id, name: 'Gamma', linked: false, canManage: true })
  await call(p.SET_LINK, workspace.id, b.id, c.id, true)
  expect((await call(p.GET_LINKS, workspace.id, b.id)).projects).toContainEqual({ projectId: c.id, name: 'Gamma', linked: true, canManage: true })
  expect(result.projects).toContainEqual({ projectId: b.id, name: 'Beta', linked: true, canManage: true })
  expect((await call(p.GET_LINKS, workspace.id, b.id)).projects).toContainEqual({ projectId: a.id, name: 'Alpha', linked: true, canManage: true })
  const target = runtime.sessions.get(bb.orchestratorSessionId)!
  target.isPrivate = true
  await expect(call(p.SET_LINK, workspace.id, a.id, b.id, false)).rejects.toThrow('PROJECT_LINK_UNAVAILABLE')
  managed.isProcessing = true
  expect(await manager.listLinkedProjects(managed)).toEqual([{ projectId: c.id, name: 'Gamma' }])
  await expect(manager.sendProjectMessage(managed, b.id, 'private')).rejects.toThrow('PROJECT_LINK_UNAVAILABLE')
  target.isPrivate = false
  managed.isPrivate = true
  await expect(manager.sendProjectMessage(managed, b.id, 'private')).rejects.toThrow('PROJECT_LINK_UNAVAILABLE')
  managed.isPrivate = false
  managed.isProcessing = true
  expect(await manager.listLinkedProjects(managed)).toEqual(expect.arrayContaining([{ projectId: b.id, name: 'Beta' }, { projectId: c.id, name: 'Gamma' }]))
  expect(() => runtime.refuseCrossProjectOrchestratorMessage(managed, target)).toThrow('Cross-project orchestrator')
  expect((await manager.sendProjectMessage(managed, b.id, 'hello')).delivery).toBe('recorded')
  expect(runtime.takeProjectLinkMessages(target)).toContain('hello')
  expect((await manager.sendProjectMessage(managed, b.id, 'revoked')).delivery).toBe('recorded')
  managed.isProcessing = false
  await call(p.SET_LINK, workspace.id, a.id, b.id, false)
  await call(p.SET_LINK, workspace.id, a.id, b.id, true)
  expect(runtime.takeProjectLinkMessages(target)).toBeNull()
  expect((await call(p.GET_LINKS, workspace.id, a.id)).projects).toContainEqual({ projectId: c.id, name: 'Gamma', linked: true, canManage: true })
  managed.isProcessing = true
  target.projectId = a.id
  await expect(manager.sendProjectMessage(managed, b.id, 'wrong project')).rejects.toThrow('PROJECT_LINK_UNAVAILABLE')
  target.projectId = b.id
  const original = manager.admitMessage
  manager.admitMessage = (async (...args: any[]) => { args[5](); args[6](); return { messageId: 'test', outcome: 'started' } }) as typeof manager.admitMessage
  managed.isProcessing = true
  runtime.projectWakeBudget.set(managed.id, managed.processingGeneration)
  expect((await manager.sendProjectMessage(managed, b.id, 'wake')).delivery).toBe('started')
  expect((await manager.sendProjectMessage(managed, b.id, 'reply')).delivery).toBe('recorded')
  managed.isProcessing = false
  manager.admitMessage = original
  await call(p.DELETE, workspace.id, b.slug)
  expect((await call(p.GET_LINKS, workspace.id, a.id)).projects).toEqual([{ projectId: c.id, name: 'Gamma', linked: true, canManage: true }])
  await manager.flushAllSessions()
})

it('runs coordination through registered RPCs with scoped synthetic replies', async () => {
  const workspace = addWorkspace({ name: 'coordination', rootPath: join(root, 'coordination') })
  const seen: Array<{ projectId: string; brief: string }> = []
  let hold = false
  let finish!: (text: string) => void
  let heldSignal!: AbortSignal
  class SyntheticManager extends SessionManager {
    protected coordinationReplyAdapter() {
      return { reply: async ({ projectId, brief, beforeDispatch, signal }: any) => {
        beforeDispatch?.()
        seen.push({ projectId, brief })
        if (hold) {
          heldSignal = signal
          return await new Promise<string>(resolve => { finish = resolve })
        }
        return 'reply ' + brief
      } }
    }
  }
  const manager = new SyntheticManager()
  manager.waitForSessionsLoaded = async () => {}
  const handlers = new Map<string, HandlerFn>()
  const server = { handle(channel: string, fn: HandlerFn) { handlers.set(channel, fn) }, push() {} } as unknown as RpcServer
  registerProjectsHandlers(server, { sessionManager: manager, platform } as unknown as HandlerDeps)
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ clientId: 'client', workspaceId: workspace.id, webContentsId: null }, workspace.id, ...args)
  const p = RPC_CHANNELS.projects
  const projects = []
  for (const name of ['App', 'Service', 'Client']) {
    const project = await call(p.CREATE, { name })
    await call(p.SET_MODE, project.slug, 'orchestration')
    projects.push(project)
  }
  const [app, service, client] = projects
  for (const peer of [service, client]) {
    await call(p.SET_LINK, app.id, peer.id, true)
    for (const [fromProjectId, toProjectId] of [[app.id, peer.id], [peer.id, app.id]])
      await call(p.COORDINATION_SETPOLICY, { fromProjectId, toProjectId, automation: true, contract: true })
  }
  const reviewed = await call(p.COORDINATION_GET, app.id)
  const approvedBriefs = [{ projectId: service.id, text: 'service private brief' }, { projectId: client.id, text: 'client private brief' }]
  const input = { requestId: 'request', hubProjectId: app.id, briefs: approvedBriefs.map(brief => ({
    ...brief, approval: reviewed.runApprovals.find((peer: { projectId: string }) => peer.projectId === brief.projectId).approval,
  })) }
  const run = await call(p.COORDINATION_START, input)
  for (let i = 0; i < 30 && seen.length < 2; i++) await Bun.sleep(100)
  expect(seen).toEqual(input.briefs.map(({ projectId, text }) => ({ projectId, brief: text })))
  const serviceView = await call(p.COORDINATION_GET, service.id)
  const clientView = await call(p.COORDINATION_GET, client.id)
  expect(serviceView.runs[0].briefs).toEqual([approvedBriefs[0]])
  expect(clientView.runs[0].briefs).toEqual([approvedBriefs[1]])
  expect(serviceView.runs[0].activity.map((x: any) => x.projectId)).toEqual([service.id])
  expect(clientView.runs[0].activity.map((x: any) => x.projectId)).toEqual([client.id])
  expect((await call(p.COORDINATION_START, input)).id).toBe(run.id)
  expect(seen).toHaveLength(2)
  const internals = manager as unknown as { coordinationWorkspaces: Map<string, { runs: { dispose(): void }; timer?: ReturnType<typeof setTimeout> }> }
  const runtime = internals.coordinationWorkspaces.get(workspace.id)!
  clearTimeout(runtime.timer)
  runtime.runs.dispose()
  internals.coordinationWorkspaces.delete(workspace.id)
  expect((await call(p.COORDINATION_START, input)).id).toBe(run.id)
  expect(seen).toHaveLength(2)
  await call(p.COORDINATION_SETTASK, app.id, { id: 'task', runId: run.id, ownerProjectId: service.id, title: 'service task', dependsOnTaskIds: [], status: 'open' })
  await call(p.COORDINATION_DRAFTCONTRACT, { id: 'contract', version: '1', fromProjectId: app.id, text: 'private contract' })
  const approvedContract = reviewed.policies.find((policy: { fromProjectId: string; toProjectId: string }) =>
    policy.fromProjectId === app.id && policy.toProjectId === service.id)
  await call(p.COORDINATION_APPROVECONTRACT, app.id, 'contract', '1', 'private contract', [{ projectId: service.id, approval: approvedContract.revision }])
  expect((await call(p.COORDINATION_GET, service.id)).tasks).toHaveLength(1)
  expect((await call(p.COORDINATION_GET, client.id)).tasks).toEqual([])
  expect((await call(p.COORDINATION_GET, service.id)).contracts).toHaveLength(1)
  expect((await call(p.COORDINATION_GET, client.id)).contracts).toEqual([])
  hold = true
  const stopped = await call(p.COORDINATION_START, { ...input, requestId: 'stop' })
  expect(heldSignal).toBeDefined()
  await call(p.COORDINATION_STOP, app.id, stopped.id)
  expect(heldSignal.aborted).toBe(true)
  finish('late result')
  await Bun.sleep(20)
  const stoppedView = (await call(p.COORDINATION_GET, app.id)).runs.find((item: any) => item.id === stopped.id)
  expect(stoppedView.status).toBe('stopped')
  expect(stoppedView.results).toEqual([])
  const stale = await call(p.COORDINATION_START, { ...input, requestId: 'stale' })
  const staleSignal = heldSignal
  const staleFinish = finish
  const sessions = (manager as unknown as { sessions: Map<string, any> }).sessions
  const peerSession = [...sessions.values()].find(session => session.projectId === service.id)
  peerSession.model = 'changed-model'
  await call(p.COORDINATION_SETPOLICY, { fromProjectId: client.id, toProjectId: app.id, automation: true, contract: true })
  expect(staleSignal.aborted).toBe(true)
  staleFinish('stale result')
  await Bun.sleep(20)
  const staleView = (await call(p.COORDINATION_GET, app.id)).runs.find((item: any) => item.id === stale.id)
  expect(staleView.results).toEqual([])
  expect(staleView.activity.find((item: any) => item.projectId === service.id).detail).toBe('authorization_changed')
  await manager.flushAllSessions()
}, 20000)

