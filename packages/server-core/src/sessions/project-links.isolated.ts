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
  let received: unknown[] = []
  seam.coordinationApi = { async get(...args) { received = args; return { projectId: args[1] } } }
  await expect(call(p.COORDINATION_GET, 'other', 'project')).rejects.toThrow('Workspace unavailable')
  expect(received).toEqual([])
  expect(await call(p.COORDINATION_GET, workspace.id, 'project')).toEqual({ projectId: 'project' })
  expect(received).toEqual([workspace.id, 'project'])
  seam.coordinationApi = { async get() { throw new Error('private runtime detail') } }
  await expect(call(p.COORDINATION_GET, workspace.id, 'project')).rejects.toThrow('COORDINATION_UNAVAILABLE')
  seam.coordinationApi = undefined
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
