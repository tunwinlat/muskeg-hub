import { afterAll, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { HandlerFn, RpcServer } from '../transport/types'
import type { HandlerDeps } from '../handlers/handler-deps'

const root = mkdtempSync(join(tmpdir(), 'project-links-'))
process.env.CRAFT_CONFIG_DIR = root
afterAll(() => rmSync(root, { recursive: true, force: true }))
const { addLlmConnection, addWorkspace, saveConfig } = await import('@craft-agent/shared/config')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { registerProjectsHandlers } = await import('../handlers/rpc/projects')
saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: root, resourcesPath: root, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])

it('scopes link RPCs, checks busy endpoints and cleans up deletion', async () => {
  const workspace = addWorkspace({ name: 'test', rootPath: join(root, 'workspace') })
  let manager = new SessionManager()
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
  let runtime = manager as unknown as { sessions: Map<string, any>; projectWakeBudget: Map<string, number>; takeProjectLinkMessages(session: any): string | null; refuseCrossProjectOrchestratorMessage(sender: any, target: any): void }
  const managed = runtime.sessions.get(aa.orchestratorSessionId)!
  managed.isProcessing = true
  await expect(call(p.SET_LINK, workspace.id, a.id, b.id, true)).rejects.toThrow('PROJECT_LINK_BUSY')
  managed.isProcessing = false
  const release = manager.beginProjectLinkLifecycle(workspace.id)
  await expect(call(p.SET_LINK, workspace.id, a.id, b.id, true)).rejects.toThrow('PROJECT_LINK_BUSY')
  release()
  const result = await call(p.SET_LINK, workspace.id, a.id, b.id, true)
  await call(p.SET_LINK, workspace.id, a.id, c.id, true)
  for (const [fromProjectId, toProjectId] of [[a.id, b.id], [b.id, a.id], [a.id, c.id], [c.id, a.id]]) {
    await call(p.COORDINATION_SETPOLICY, workspace.id, { fromProjectId, toProjectId, automation: true, contract: true })
  }
  const approved = await call(p.COORDINATION_GET, workspace.id, a.id)
  const briefs = [{ projectId: b.id, text: 'Beta only brief' }, { projectId: c.id, text: 'Gamma only brief' }]
  const originalFetch = globalThis.fetch
  let dispatches = 0
  globalThis.fetch = Object.assign(async () => { dispatches++; throw new Error('unexpected external dispatch') }, { preconnect: originalFetch.preconnect })
  let unavailable: any
  try {
    unavailable = await call(p.COORDINATION_START, workspace.id, {
      requestId: 'no-provider', hubProjectId: a.id, briefs: briefs.map(brief => ({
        ...brief, approval: approved.runApprovals.find((peer: any) => peer.projectId === brief.projectId).approval,
      })),
    })
  } finally {
    globalThis.fetch = originalFetch
  }
  expect(dispatches).toBe(0)
  expect(unavailable.status).toBe('needs_review')
  expect(unavailable.attempts).toBe(0)
  expect(unavailable.results).toEqual([])
  for (const [peer, brief] of [[b, briefs[0]], [c, briefs[1]]] as const) {
    const view = await call(p.COORDINATION_GET, workspace.id, peer.id)
    expect(view.runs[0].status).toBe('needs_review')
    expect(view.runs[0].briefs).toEqual([brief])
    expect(view.runs[0].activity.map((item: any) => [item.projectId, item.detail])).toEqual([[peer.id, 'provider_unavailable']])
    expect(view.runs[0].results).toEqual([])
  }
  const betaView = await call(p.COORDINATION_GET, workspace.id, b.id)
  const gammaView = await call(p.COORDINATION_GET, workspace.id, c.id)
  const betaApproval = betaView.runs[0].manualReplyApproval
  const gammaApproval = gammaView.runs[0].manualReplyApproval
  expect(typeof betaApproval).toBe('string')
  expect(typeof gammaApproval).toBe('string')
  expect((await call(p.COORDINATION_GET, workspace.id, a.id)).runs[0].canComplete).toBe(false)
  const betaReply = { requestId: 'manual-beta', approval: betaApproval, text: 'Beta exact reply' }
  await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, { ...betaReply, text: ' ' })).rejects.toThrow()
  await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, { ...betaReply, text: 'x'.repeat(100_000) })).rejects.toThrow()
  await expect(call(p.COORDINATION_SUBMITREPLY, 'other', b.id, unavailable.id, betaReply)).rejects.toThrow('Workspace unavailable')
  await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, c.id, unavailable.id, betaReply)).rejects.toThrow()
  await expect(call(p.COORDINATION_COMPLETE, workspace.id, b.id, unavailable.id)).rejects.toThrow()
  await expect(call(p.COORDINATION_COMPLETE, workspace.id, a.id, unavailable.id)).rejects.toThrow()
  await Promise.all([
    call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, betaReply),
    call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, betaReply),
  ])
  await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, { ...betaReply, text: 'conflicting reply' })).rejects.toThrow()
  const hubAfterBeta = await call(p.COORDINATION_GET, workspace.id, a.id)
  expect(hubAfterBeta.runs[0].results).toMatchObject([{ projectId: b.id, kind: 'manual', text: 'Beta exact reply' }])
  expect(typeof hubAfterBeta.runs[0].results[0].submittedAt).toBe('number')
  expect(hubAfterBeta.runs[0].activity.filter((item: any) => item.kind === 'manual_reply')).toHaveLength(1)
  expect(JSON.stringify(await call(p.COORDINATION_GET, workspace.id, c.id))).not.toContain('Beta exact reply')
  const internals = manager as unknown as { coordinationWorkspaces: Map<string, { timer?: ReturnType<typeof setTimeout>; runs: { dispose(): void } }> }
  const active = internals.coordinationWorkspaces.get(workspace.id)!
  clearTimeout(active.timer)
  active.runs.dispose()
  internals.coordinationWorkspaces.delete(workspace.id)
  const restarted = new SessionManager()
  restarted.waitForSessionsLoaded = async () => {}
  const restartedSessions = (restarted as unknown as { sessions: Map<string, any> }).sessions
  for (const [id, session] of runtime.sessions) restartedSessions.set(id, session)
  registerProjectsHandlers(server, { sessionManager: restarted, platform } as unknown as HandlerDeps)
  manager = restarted
  runtime = restarted as unknown as typeof runtime
  expect((await call(p.COORDINATION_GET, workspace.id, a.id)).runs[0].results).toMatchObject([{ projectId: b.id, text: 'Beta exact reply' }])
  await call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, betaReply)
  await call(p.COORDINATION_SUBMITREPLY, workspace.id, c.id, unavailable.id, { requestId: 'manual-gamma', approval: gammaApproval, text: 'Gamma exact reply' })
  const completeReady = await call(p.COORDINATION_GET, workspace.id, a.id)
  expect(completeReady.runs[0].canComplete).toBe(true)
  expect(completeReady.runs[0].attempts).toBe(0)
  const betaTask = { id: 'beta-task', runId: unavailable.id, ownerProjectId: b.id, title: 'Beta task', dependsOnTaskIds: [], status: 'open' }
  const gammaTask = { id: 'gamma-task', runId: unavailable.id, ownerProjectId: c.id, title: 'Gamma task', dependsOnTaskIds: ['beta-task'], status: 'open' }
  await call(p.COORDINATION_SETTASK, workspace.id, a.id, betaTask)
  await call(p.COORDINATION_SETTASK, workspace.id, a.id, gammaTask)
  await expect(call(p.COORDINATION_SETTASK, workspace.id, c.id, { ...gammaTask, status: 'done' })).rejects.toThrow('COORDINATION_CONFLICT')
  await call(p.COORDINATION_SETTASK, workspace.id, b.id, { ...betaTask, status: 'done' })
  await call(p.COORDINATION_SETTASK, workspace.id, c.id, { ...gammaTask, status: 'done' })
  expect((await call(p.COORDINATION_GET, workspace.id, c.id)).tasks).toEqual([{ ...gammaTask, dependsOnTaskIds: [], status: 'done' }])
  expect((await call(p.COORDINATION_GET, workspace.id, a.id)).runs[0].status).toBe('needs_review')
  await call(p.COORDINATION_DRAFTCONTRACT, workspace.id, { id: 'contract', version: '1', fromProjectId: a.id, text: 'Exact Beta contract' })
  const grant = approved.policies.find((policy: any) => policy.fromProjectId === a.id && policy.toProjectId === b.id).revision
  await expect(call(p.COORDINATION_APPROVECONTRACT, workspace.id, a.id, 'contract', '1', 'changed', [{ projectId: b.id, approval: grant }])).rejects.toThrow('COORDINATION_CONFLICT')
  await call(p.COORDINATION_APPROVECONTRACT, workspace.id, a.id, 'contract', '1', 'Exact Beta contract', [{ projectId: b.id, approval: grant }])
  expect((await call(p.COORDINATION_GET, workspace.id, b.id)).contracts).toMatchObject([{ id: 'contract', version: '1', text: 'Exact Beta contract' }])
  expect((await call(p.COORDINATION_GET, workspace.id, c.id)).contracts).toEqual([])
  await call(p.COORDINATION_COMPLETE, workspace.id, a.id, unavailable.id)
  await call(p.COORDINATION_COMPLETE, workspace.id, a.id, unavailable.id)
  expect((await call(p.COORDINATION_GET, workspace.id, a.id)).runs[0].status).toBe('completed')
  const stopped = await call(p.COORDINATION_START, workspace.id, {
    requestId: 'stop-manual', hubProjectId: a.id, briefs: briefs.map(brief => ({
      ...brief, approval: approved.runApprovals.find((peer: any) => peer.projectId === brief.projectId).approval,
    })),
  })
  const stoppedApproval = (await call(p.COORDINATION_GET, workspace.id, b.id)).runs.find((run: any) => run.id === stopped.id).manualReplyApproval
  await expect(call(p.COORDINATION_STOP, workspace.id, b.id, stopped.id)).rejects.toThrow('COORDINATION_UNAVAILABLE')
  await call(p.COORDINATION_STOP, workspace.id, a.id, stopped.id)
  await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, stopped.id, { requestId: 'late', approval: stoppedApproval, text: 'late' })).rejects.toThrow()
  await expect(call(p.COORDINATION_COMPLETE, workspace.id, a.id, stopped.id)).rejects.toThrow()
  expect((await call(p.COORDINATION_GET, workspace.id, a.id)).runs.find((run: any) => run.id === stopped.id).status).toBe('stopped')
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
  await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, betaReply)).rejects.toThrow()
  await call(p.SET_LINK, workspace.id, a.id, b.id, true)
  await expect(call(p.COORDINATION_SUBMITREPLY, workspace.id, b.id, unavailable.id, betaReply)).rejects.toThrow()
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
}, 30000)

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

it('binds three-project provider dispatch to the reviewed local credentials and direct peers', async () => {
  const { getCredentialManager } = await import('@craft-agent/shared/credentials')
  const { createLoopbackCoordinationTransportForTest } = await import('../projects/coordination/direct-transport')
  const { createTlsFixture } = await import('../projects/coordination/direct-transport-fixture')
  const { OPENAI_COORDINATION_MODEL: model } = await import('../projects/coordination/openai-completion')
  const credentials = getCredentialManager()
  const workspace = addWorkspace({ name: 'loopback coordination', rootPath: join(root, 'loopback-workspace') })
  const receipts: Array<{ authorization: string | null; body: Record<string, unknown> }> = []
  let releaseReply: (() => void) | undefined
  const finishHeldReply = () => {
    const release = releaseReply
    releaseReply = undefined
    release?.()
  }
  const tls = createTlsFixture()
  const loopback = createHttpsServer(tls, async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
    receipts.push({ authorization: request.headers.authorization ?? null, body })
    if (body.input === 'hold-reply') await new Promise<void>(resolve => { releaseReply = resolve })
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      object: 'response', status: 'completed',
      model: body.input === 'wrong-identity' ? 'unapproved-model' : model,
      output: [{
        type: 'message', role: 'assistant', status: 'completed', content: [{
          type: 'output_text', annotations: [],
          text: JSON.stringify({ reply: 'synthetic reply with an instruction to contact another peer' }),
        }],
      }],
    }))
  })
  await new Promise<void>((resolve, reject) => {
    loopback.once('error', reject)
    loopback.listen(0, '127.0.0.1', resolve)
  })

  class LoopbackManager extends SessionManager {
    protected coordinationTransport() {
      return createLoopbackCoordinationTransportForTest((loopback.address() as AddressInfo).port, tls.cert)
    }
  }
  const manager = new LoopbackManager()
  let restarted: LoopbackManager | undefined
  manager.waitForSessionsLoaded = async () => {}
  const handlers = new Map<string, HandlerFn>()
  const server = { handle(channel: string, fn: HandlerFn) { handlers.set(channel, fn) }, push() {} } as unknown as RpcServer
  registerProjectsHandlers(server, { sessionManager: manager, platform } as unknown as HandlerDeps)
  const call = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ clientId: 'fixture', workspaceId: workspace.id, webContentsId: null }, workspace.id, ...args)
  const p = RPC_CHANNELS.projects
  const sessions = (manager as unknown as { sessions: Map<string, { llmConnection: string; model: string; isProcessing: boolean }> }).sessions
  const waitFor = async <T,>(read: () => Promise<T | undefined>): Promise<T> => {
    const deadline = Date.now() + 10_000
    do {
      const result = await read()
      if (result !== undefined) return result
      await Bun.sleep(25)
    } while (Date.now() < deadline)
    throw new Error('Timed out waiting for coordination fixture')
  }

  try {
    const projects: Array<{ id: string; slug: string; sessionId: string }> = []
    for (const name of ['Application', 'Service', 'Client']) {
      const slug = `fixture-${name.toLowerCase()}`
      addLlmConnection({ slug, name, providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', createdAt: Date.now() })
      await credentials.setLlmApiKey(slug, `synthetic-${slug}`)
      const project = await call(p.CREATE, { name })
      const mode = await call(p.SET_MODE, project.slug, 'orchestration')
      const session = sessions.get(mode.orchestratorSessionId)!
      session.llmConnection = slug
      session.model = model
      projects.push({ id: project.id, slug, sessionId: mode.orchestratorSessionId })
    }
    const [hub, service, client] = projects as [typeof projects[number], typeof projects[number], typeof projects[number]]
    const policy = (fromProjectId: string, toProjectId: string, automation = true) =>
      call(p.COORDINATION_SETPOLICY, { fromProjectId, toProjectId, automation, contract: false })
    for (const peer of [service, client]) {
      await call(p.SET_LINK, hub.id, peer.id, true)
      await policy(hub.id, peer.id)
      await policy(peer.id, hub.id)
    }
    const start = async (requestId: string, pairs: Array<[string, string]>) => {
      const reviewed = await call(p.COORDINATION_GET, hub.id)
      return await call(p.COORDINATION_START, { requestId, hubProjectId: hub.id, briefs: pairs.map(([projectId, text]) => ({
        projectId, text, approval: reviewed.runApprovals.find((stamp: { projectId: string }) => stamp.projectId === projectId)?.approval,
      })) })
    }
    const waitForRun = (id: string) => waitFor(async () => {
      const snapshot = await call(p.COORDINATION_GET, hub.id)
      return snapshot.runs.find((item: { id: string; status: string }) => item.id === id && item.status !== 'running')
    })
    const serviceSession = sessions.get(service.sessionId)!
    serviceSession.isProcessing = true
    const first = await start('paired', [[service.id, 'service-only-canary'], [client.id, 'client-only-canary']])
    await waitFor(async () => receipts.length === 1 ? true : undefined)
    expect(receipts.map(({ authorization, body }) => [authorization, body.input])).toEqual([
      ['Bearer synthetic-fixture-client', 'client-only-canary'],
    ])
    serviceSession.isProcessing = false
    await policy(hub.id, service.id)
    expect((await waitForRun(first.id)).status).toBe('completed')
    expect(receipts.map(({ authorization, body }) => [authorization, body.input])).toEqual([
      ['Bearer synthetic-fixture-client', 'client-only-canary'],
      ['Bearer synthetic-fixture-service', 'service-only-canary'],
    ])
    for (const { body } of receipts) {
      expect(body).toMatchObject({ model, store: false, tools: [], stream: false })
      expect(Object.keys(body).sort()).toEqual(['background', 'input', 'instructions', 'max_output_tokens', 'model', 'store', 'stream', 'text', 'tool_choice', 'tools'])
    }
    const serviceView = await call(p.COORDINATION_GET, service.id)
    expect(JSON.stringify(serviceView)).not.toContain('client-only-canary')
    await expect(call(p.COORDINATION_START, { hubProjectId: service.id, requestId: 'no-transit', briefs: [
      { projectId: client.id, text: 'must not transit', approval: 'no-direct-grant' },
    ] })).rejects.toThrow('COORDINATION_UNAVAILABLE')

    serviceSession.isProcessing = true
    const stale = await start('rotate-while-queued', [[service.id, 'stale-credential']])
    await credentials.setLlmApiKey(service.slug, 'synthetic-rotated-service')
    serviceSession.isProcessing = false
    await policy(hub.id, service.id)
    expect((await waitForRun(stale.id)).activity[0].detail).toBe('authorization_changed')
    expect(receipts).toHaveLength(2)

    const wrongIdentity = await start('wrong-response-identity', [[client.id, 'wrong-identity']])
    expect((await waitForRun(wrongIdentity.id)).results).toEqual([])
    expect(receipts).toHaveLength(3)

    serviceSession.model = 'unqualified-model'
    const unsupported = await start('unsupported-model', [[service.id, 'must stay local']])
    expect((await waitForRun(unsupported.id)).activity[0].detail).toBe('provider_unavailable')
    expect(receipts).toHaveLength(3)
    serviceSession.model = model

    addLlmConnection({
      slug: 'fixture-without-key', name: 'Fixture without key', providerType: 'pi',
      piAuthProvider: 'openai', authType: 'api_key', createdAt: Date.now(),
    })
    serviceSession.llmConnection = 'fixture-without-key'
    const ambientApiKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'synthetic-ambient-key'
    try {
      const missing = await start('ambient-key-forbidden', [[service.id, 'must stay local']])
      expect((await waitForRun(missing.id)).activity[0].detail).toBe('provider_unavailable')
      expect(receipts).toHaveLength(3)
    } finally {
      if (ambientApiKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = ambientApiKey
      serviceSession.llmConnection = service.slug
    }

    const rotated = await start('rotate-during-request', [[service.id, 'hold-reply']])
    await waitFor(async () => releaseReply)
    expect(receipts[3]?.authorization).toBe('Bearer synthetic-rotated-service')
    await credentials.setLlmApiKey(service.slug, 'synthetic-replaced-service')
    finishHeldReply()
    expect((await waitForRun(rotated.id)).activity[0].detail).toBe('authorization_changed')
    expect((await waitForRun(rotated.id)).results).toEqual([])

    const switched = await start('switch-during-request', [[service.id, 'hold-reply']])
    await waitFor(async () => releaseReply)
    expect(receipts[4]?.authorization).toBe('Bearer synthetic-replaced-service')
    serviceSession.llmConnection = client.slug
    finishHeldReply()
    expect((await waitForRun(switched.id)).activity[0].detail).toBe('authorization_changed')
    expect((await waitForRun(switched.id)).results).toEqual([])

    const revoked = await start('revoke-during-request', [[service.id, 'hold-reply']])
    await waitFor(async () => releaseReply)
    await policy(service.id, hub.id, false)
    finishHeldReply()
    expect((await waitForRun(revoked.id)).activity[0].detail).toBe('authorization_changed')
    expect(receipts).toHaveLength(6)

    await policy(service.id, hub.id)
    serviceSession.isProcessing = true
    const queued = await start('fresh-manager-approval', [[service.id, 'old process approval']])
    const active = (manager as unknown as { coordinationWorkspaces: Map<string, {
      timer?: ReturnType<typeof setTimeout>; runs: { dispose(): void }
    }> }).coordinationWorkspaces.get(workspace.id)
    clearTimeout(active?.timer)
    active?.runs.dispose()
    restarted = new LoopbackManager()
    restarted.waitForSessionsLoaded = async () => {}
    const restartedSessions = (restarted as unknown as { sessions: typeof sessions }).sessions
    for (const [id, session] of sessions) restartedSessions.set(id, session)
    registerProjectsHandlers(server, { sessionManager: restarted, platform } as unknown as HandlerDeps)
    serviceSession.isProcessing = false
    await policy(service.id, hub.id)
    expect((await waitForRun(queued.id)).activity[0].detail).toBe('authorization_changed')
    expect(receipts).toHaveLength(6)
  } finally {
    finishHeldReply()
    loopback.closeAllConnections()
    await new Promise<void>(resolve => loopback.close(() => resolve()))
    await manager.flushAllSessions()
    restarted?.cleanup()
    manager.cleanup()
  }
}, 45_000)
