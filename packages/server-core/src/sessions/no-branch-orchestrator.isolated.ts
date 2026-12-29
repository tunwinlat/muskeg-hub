import { afterAll, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The project orchestrator is the project's single main chat, so it can't be branched: the DTO says
// so (the UI hides Branch through supportsBranching) and createSession refuses it server-side.
// Isolated: the workspace and config live in a throwaway directory.

const configDir = mkdtempSync(join(tmpdir(), 'no-branch-orchestrator-'))
process.env.CRAFT_CONFIG_DIR = configDir
afterAll(() => rmSync(configDir, { recursive: true, force: true }))

const backend = await import('@craft-agent/shared/agent/backend')
mock.module('@craft-agent/shared/agent/backend', () => ({
  ...backend,
  createBackendFromResolvedContext: () => ({
    supportsBranching: true,
    postInit: async () => ({}),
    ensureBranchReady: async () => {},
    getSummarizeCallback: () => undefined,
    setPermissionMode: () => {},
    destroy: () => {},
  }),
}))

const { addWorkspace, saveConfig } = await import('@craft-agent/shared/config')
const { createProject } = await import('@craft-agent/shared/projects')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { ORCHESTRATOR_BRANCH_ERROR } = await import('./orchestration')

saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
setSessionPlatform({ logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false } as Parameters<typeof setSessionPlatform>[0])

type Managed = ReturnType<typeof import('./SessionManager').createManagedSession>
type Runtime = { sessions: Map<string, Managed> }

function harness(name: string) {
  const workspace = addWorkspace({ name, rootPath: join(configDir, name) })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const events: Array<{ channel: string; event: { type: string; sessionId?: string; supportsBranching?: boolean } }> = []
  manager.setEventSink(((channel: string, _target: unknown, event: never) => { events.push({ channel, event }) }) as never)
  const runtime = manager as unknown as Runtime
  const sessionDirs = () => readdirSync(join(workspace.rootPath, 'sessions')).filter(d => !d.startsWith('.'))
  /** A session of the project with one user message, ready to be branched from. */
  const chat = async (projectId?: string) => {
    const session = await manager.createSession(workspace.id, projectId ? { projectId } : {})
    const managed = runtime.sessions.get(session.id)!
    managed.messages.push({ id: `msg-${session.id}`, role: 'user', content: 'hello', timestamp: 1 } as never)
    managed.sdkSessionId = `sdk-${session.id}` // a branch forks the parent's SDK session, so it needs one
    return { id: session.id, messageId: `msg-${session.id}`, managed }
  }
  const supportsBranching = (id: string) => manager.getSessions(workspace.id).find(s => s.id === id)?.supportsBranching
  return { workspace, manager, runtime, events, chat, sessionDirs, supportsBranching }
}

it('refuses to branch the orchestrator before copying anything, and says so in the DTO', async () => {
  const h = harness('refuse')
  const project = createProject(h.workspace.rootPath, { name: 'Atlas' })
  const { orchestratorSessionId } = await h.manager.setProjectMode(h.workspace.id, project.slug, 'orchestration')
  const orchestrator = h.runtime.sessions.get(orchestratorSessionId!)!
  orchestrator.messages.push({ id: 'o1', role: 'user', content: 'plan', timestamp: 1 } as never)

  expect(h.supportsBranching(orchestratorSessionId!)).toBe(false)
  expect((await h.manager.getSession(orchestratorSessionId!))?.supportsBranching).toBe(false)
  expect(h.manager.getSessions(h.workspace.id).find(s => s.id === orchestratorSessionId)?.supportsMessageDeliveryQueue).toBe(true)
  expect((await h.manager.getSession(orchestratorSessionId!))?.supportsMessageDeliveryQueue).toBe(true)
  expect(h.manager.getSessionSnapshot(orchestratorSessionId!)?.supportsMessageDeliveryQueue).toBe(true)
  expect(h.manager.getSessionSnapshot(orchestratorSessionId!)?.supportsBranching).toBe(false)

  const before = h.sessionDirs()
  await expect(h.manager.createSession(h.workspace.id, { branchFromSessionId: orchestratorSessionId, branchFromMessageId: 'o1' }))
    .rejects.toThrow(ORCHESTRATOR_BRANCH_ERROR)
  expect(h.sessionDirs()).toEqual(before) // no half-made branch left behind
  expect(h.runtime.sessions.size).toBe(1)
  // The refusal doesn't depend on the message: a bad message id gets the same answer
  await expect(h.manager.createSession(h.workspace.id, { branchFromSessionId: orchestratorSessionId, branchFromMessageId: 'nope' }))
    .rejects.toThrow(ORCHESTRATOR_BRANCH_ERROR)
})

it('still branches an ordinary chat and a standard-mode project main chat', async () => {
  const h = harness('allowed')
  const project = createProject(h.workspace.rootPath, { name: 'Plain' })
  const loose = await h.chat()
  const inProject = await h.chat(project.id)
  expect(h.supportsBranching(loose.id)).toBe(true)
  expect(h.supportsBranching(inProject.id)).toBe(true)

  const looseBranch = await h.manager.createSession(h.workspace.id, { branchFromSessionId: loose.id, branchFromMessageId: loose.messageId })
  expect(looseBranch.branchFromSessionId).toBe(loose.id)
  expect(looseBranch.supportsBranching).toBe(true)

  const projectBranch = await h.manager.createSession(h.workspace.id, { branchFromSessionId: inProject.id, branchFromMessageId: inProject.messageId })
  expect(projectBranch).toMatchObject({ projectId: project.id, supportsBranching: true })
})

it('refuses to branch a cold native chat after its original connection disappears', async () => {
  const h = harness('native-connection-missing')
  const { id, messageId, managed } = await h.chat()
  managed.sdkSessionId = 'muse:provider-session'
  managed.llmConnection = 'deleted-native-connection'

  expect(h.supportsBranching(id)).toBe(false)
  const before = h.sessionDirs()
  await expect(h.manager.createSession(h.workspace.id, { branchFromSessionId: id, branchFromMessageId: messageId }))
    .rejects.toThrow('Native agents do not support branching')
  expect(h.sessionDirs()).toEqual(before)
})

it('keeps the orchestrator unbranchable only while its project is in orchestration mode, and tells clients when the role changes', async () => {
  const h = harness('role')
  const project = createProject(h.workspace.rootPath, { name: 'Roles' })
  const main = await h.chat(project.id)
  expect(h.supportsBranching(main.id)).toBe(true)

  const entered = await h.manager.setProjectMode(h.workspace.id, project.slug, 'orchestration')
  const orchestratorId = entered.orchestratorSessionId!
  expect(orchestratorId).not.toBe(main.id) // entering creates its own orchestrator; the existing chat stays ordinary
  expect(h.supportsBranching(main.id)).toBe(true)
  expect(h.supportsBranching(orchestratorId)).toBe(false)
  const roleEvents = () => h.events.filter(e => e.event.type === 'connection_changed' && e.event.sessionId === orchestratorId)
  expect(roleEvents().at(-1)?.event.supportsBranching).toBe(false)

  // A session on the workspace default connection has none stored: the refresh sends an empty slug
  // ("unchanged"), never a made-up one, which the renderer would show as the session's connection
  expect(h.runtime.sessions.get(orchestratorId)!.llmConnection).toBeUndefined()
  expect(roleEvents().every(e => (e.event as { connectionSlug?: string }).connectionSlug === '')).toBe(true)

  // Back to standard mode: the same chat is an ordinary one again
  await h.manager.setProjectMode(h.workspace.id, project.slug, 'standard')
  expect(h.supportsBranching(orchestratorId)).toBe(true)
  expect(roleEvents().at(-1)?.event.supportsBranching).toBe(true)
  const orchestrator = h.runtime.sessions.get(orchestratorId)!
  orchestrator.messages.push({ id: 'o1', role: 'user', content: 'hi', timestamp: 1 } as never)
  orchestrator.sdkSessionId = 'sdk-orchestrator'
  const branch = await h.manager.createSession(h.workspace.id, { branchFromSessionId: orchestratorId, branchFromMessageId: 'o1' })
  expect(branch.branchFromSessionId).toBe(orchestratorId)

  // Entering again resumes the same chat and locks it again
  await h.manager.setProjectMode(h.workspace.id, project.slug, 'orchestration')
  expect(roleEvents().at(-1)?.event.supportsBranching).toBe(false)
  await expect(h.manager.createSession(h.workspace.id, { branchFromSessionId: orchestratorId, branchFromMessageId: 'o1' }))
    .rejects.toThrow(ORCHESTRATOR_BRANCH_ERROR)
})

it('a branch of a delegated session inherits the project but none of the delegation linkage', async () => {
  const h = harness('delegated')
  const project = createProject(h.workspace.rootPath, { name: 'Teams' })
  const { orchestratorSessionId } = await h.manager.setProjectMode(h.workspace.id, project.slug, 'orchestration')
  const member = await h.chat(project.id)
  const now = Date.now()
  member.managed.parentSessionId = orchestratorSessionId
  member.managed.team = { teamSlug: 'eng', profileId: 'backend' }
  member.managed.delegation = { kind: 'member', title: 'Do it', task: 'Do it', status: 'running', startedAt: now, updatedAt: now }
  member.managed.taskSlug = 'a-task'
  expect(h.supportsBranching(member.id)).toBe(true) // a delegated session is not the orchestrator

  const branch = await h.manager.createSession(h.workspace.id, { branchFromSessionId: member.id, branchFromMessageId: member.messageId })
  const created = h.runtime.sessions.get(branch.id)!
  expect(created.projectId).toBe(project.id)
  expect(created.parentSessionId).toBeUndefined()
  expect(created.delegation).toBeUndefined()
  expect(created.team).toBeUndefined()
  expect(created.taskSlug).toBeUndefined()
  expect(h.supportsBranching(branch.id)).toBe(true)
})

it('refreshes the branching capability of a chat that moves into or out of a project', async () => {
  const h = harness('moved')
  const project = createProject(h.workspace.rootPath, { name: 'Movers' })
  const chat = await h.chat()
  const refreshes = () => h.events.filter(e => e.event.type === 'connection_changed' && e.event.sessionId === chat.id)
  expect(refreshes()).toHaveLength(0)

  await h.manager.setSessionProjectId(chat.id, project.id)
  expect(refreshes()).toHaveLength(1)
  expect(refreshes()[0]!.event.supportsBranching).toBe(true)
  expect((refreshes()[0]!.event as { connectionSlug?: string }).connectionSlug).toBe('') // "unchanged", never a made-up slug

  await h.manager.setSessionProjectId(chat.id, null)
  expect(refreshes()).toHaveLength(2)
  expect(h.supportsBranching(chat.id)).toBe(true)
})
