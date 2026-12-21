import { expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'branch-rollback-'))
process.env.CRAFT_CONFIG_DIR = configDir
const backend = await import('@craft-agent/shared/agent/backend')
mock.module('@craft-agent/shared/agent/backend', () => ({
  ...backend,
  createBackendFromResolvedContext: () => ({
    supportsBranching: true, postInit: async () => ({}), ensureBranchReady: async () => {},
    getSummarizeCallback: () => undefined, setPermissionMode: () => {}, destroy: () => {},
  }),
}))
const { addWorkspace, saveConfig } = await import('@craft-agent/shared/config')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { registerWorkspaceCoreHandlers } = await import('../handlers/rpc/workspace')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { assertPathReadable } = await import('./private-access')
saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
setSessionPlatform({ logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false } as Parameters<typeof setSessionPlatform>[0])

it.skipIf(process.platform === 'win32')('rolls back a branch when a later referenced attachment is a symlink', async () => {
  const workspaceRoot = mkdtempSync(join(tmpdir(), 'branch-rollback-workspace-'))
  const workspace = addWorkspace({ name: 'branch-rollback', rootPath: workspaceRoot })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const parent = await manager.createSession(workspace.id)
  const sessionsDir = join(workspace.rootPath, 'sessions')
  const parentDir = join(sessionsDir, parent.id)
  const original = join(parentDir, 'attachments', 'original.png')
  const link = join(parentDir, 'attachments', 'link.png')
  const outside = join(configDir, 'outside')
  writeFileSync(original, 'parent')
  writeFileSync(outside, 'sentinel')
  symlinkSync(outside, link)
  const managed = (manager as unknown as { sessions: Map<string, any> }).sessions.get(parent.id)!
  managed.sdkSessionId = 'sdk-parent'
  const attachment = (storedPath: string) => ({ id: storedPath, type: 'image', name: 'image', mimeType: 'image/png', size: 6, storedPath })
  managed.messages.push({ id: 'message', role: 'user', content: 'hello', timestamp: 1, attachments: [attachment(original), attachment(link)] })
  const before = readdirSync(sessionsDir).filter(name => !name.startsWith('.')).sort()
  await expect(manager.createSession(workspace.id, { branchFromSessionId: parent.id, branchFromMessageId: 'message' })).rejects.toThrow('symlink')
  expect(readdirSync(sessionsDir).filter(name => !name.startsWith('.')).sort()).toEqual(before)
  expect(manager.getPendingBranchFolders()).toEqual([])
  expect(readdirSync(join(sessionsDir, '.branch-copy-pending'))).toEqual([])
  expect(readFileSync(original, 'utf8')).toBe('parent')
  expect(readFileSync(outside, 'utf8')).toBe('sentinel')
})

it('recovers pending markers before an existing workspace is added', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pending-workspace-'))
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  manager.recoverPendingBranchFiles(root) // A workspace can be removed and later re-added.
  const folder = join(root, 'sessions', 'candidate')
  mkdirSync(join(root, 'sessions', '.branch-copy-pending'), { recursive: true })
  mkdirSync(join(folder, 'attachments'), { recursive: true })
  writeFileSync(join(root, 'sessions', '.branch-copy-pending', 'candidate'), '')
  const file = join(folder, 'attachments', 'image')
  writeFileSync(file, 'private')
  const handlers = new Map<string, (...args: any[]) => any>()
  const server = { handle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler) }
  const deps = { sessionManager: manager, platform: { logger } }
  registerWorkspaceCoreHandlers(server as never, deps as never)
  await handlers.get(RPC_CHANNELS.workspaces.CREATE)!({}, root, 'Recovered workspace')
  expect(manager.getPendingBranchFolders()).toContain(folder)
  await expect(assertPathReadable({ clientId: 'client' }, file, manager)).rejects.toThrow('PRIVATE_LOCKED')
})

it('cleans up when backend preflight fails', async () => {
  const root = mkdtempSync(join(tmpdir(), 'branch-preflight-workspace-'))
  const workspace = addWorkspace({ name: 'branch-preflight', rootPath: root })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const parent = await manager.createSession(workspace.id)
  const runtime = manager as unknown as { sessions: Map<string, any>; getOrCreateAgent: () => Promise<never> }
  const managed = runtime.sessions.get(parent.id)!
  managed.sdkSessionId = 'sdk-parent'
  managed.messages.push({ id: 'message', role: 'user', content: 'hello', timestamp: 1 })
  runtime.getOrCreateAgent = async () => { throw new Error('synthetic preflight') }
  await expect(manager.createSession(workspace.id, { branchFromSessionId: parent.id, branchFromMessageId: 'message' }))
    .rejects.toThrow('Could not create branch: synthetic preflight')
  expect([...runtime.sessions.keys()]).toEqual([parent.id])
  expect(manager.getPendingBranchFolders()).toEqual([])
  expect(readdirSync(join(root, 'sessions')).filter(name => !name.startsWith('.'))).toEqual([parent.id])
})

it('keeps non-branch publication failure cleanup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'nonbranch-publication-'))
  const workspace = addWorkspace({ name: 'nonbranch-publication', rootPath: root })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  await expect(manager.createSession(workspace.id, undefined, { preparePublication: () => { throw new Error('publication refused') } }))
    .rejects.toThrow('publication refused')
  expect(readdirSync(join(root, 'sessions')).filter(name => !name.startsWith('.'))).toEqual([])
})

it('rejects missing, malformed, pending and cross-workspace sources at the manager boundary', async () => {
  const root = mkdtempSync(join(tmpdir(), 'branch-source-'))
  const workspace = addWorkspace({ name: 'branch-source', rootPath: root })
  const other = addWorkspace({ name: 'branch-other', rootPath: mkdtempSync(join(tmpdir(), 'branch-other-')) })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const parent = await manager.createSession(workspace.id)
  const options = (id: string) => ({ branchFromSessionId: id, branchFromMessageId: 'message' })
  mkdirSync(join(root, 'sessions', 'disk-only'))
  writeFileSync(join(root, 'sessions', 'disk-only', 'session.jsonl'), '{"id":"disk-only"}\n')
  await expect(manager.createSession(workspace.id, options('../escape'))).rejects.toThrow()
  await expect(manager.createSession(workspace.id, options('disk-only'))).rejects.toThrow('Invalid branch source')
  await expect(manager.createSession(other.id, options(parent.id))).rejects.toThrow('Invalid branch source')
  const pending = (manager as any).pendingBranchFiles
  pending.register(join(root, 'sessions', parent.id))
  await expect(manager.createSession(workspace.id, options(parent.id))).rejects.toThrow('Invalid branch source')
})

it('rolls back copied files when authorization is revoked before publication', async () => {
  const root = mkdtempSync(join(tmpdir(), 'branch-relock-'))
  const workspace = addWorkspace({ name: 'branch-relock', rootPath: root })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const parent = await manager.createSession(workspace.id)
  const runtime = manager as any
  const managed = runtime.sessions.get(parent.id)
  managed.sdkSessionId = 'sdk-parent'
  const original = join(root, 'sessions', parent.id, 'attachments', 'original.png')
  writeFileSync(original, 'parent')
  managed.messages.push({ id: 'message', role: 'user', content: 'hello', timestamp: 1, attachments: [{ id: 'a', type: 'image', name: 'image', mimeType: 'image/png', size: 6, storedPath: original }] })
  runtime.getOrCreateAgent = async (session: any) => { session.agent = { ensureBranchReady: async () => {}, destroy: () => {} } }
  let checks = 0
  await expect(manager.createSession(workspace.id, { branchFromSessionId: parent.id, branchFromMessageId: 'message' }, {
    authorizeBranchSource: () => { if (++checks === 2) throw new Error('revoked') },
  })).rejects.toThrow('revoked')
  expect(checks).toBe(2)
  expect([...runtime.sessions.keys()]).toEqual([parent.id])
  expect(manager.getPendingBranchFolders()).toEqual([])
  expect(readdirSync(join(root, 'sessions')).filter(name => !name.startsWith('.'))).toEqual([parent.id])
  expect(readFileSync(original, 'utf8')).toBe('parent')
})

it('requires an authorizer for a private source and copies only through the selected message', async () => {
  const root = mkdtempSync(join(tmpdir(), 'branch-cutoff-'))
  const workspace = addWorkspace({ name: 'branch-cutoff', rootPath: root })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  const parent = await manager.createSession(workspace.id)
  const runtime = manager as any
  const managed = runtime.sessions.get(parent.id)
  managed.sdkSessionId = 'sdk-parent'
  const first = join(root, 'sessions', parent.id, 'attachments', 'first.png')
  const later = join(root, 'sessions', parent.id, 'attachments', 'later.png')
  writeFileSync(first, 'first'); writeFileSync(later, 'later')
  const attachment = (storedPath: string) => ({ id: storedPath, type: 'image', name: 'image', mimeType: 'image/png', size: 5, storedPath })
  managed.messages.push({ id: 'first', role: 'user', content: 'first', timestamp: 1, attachments: [attachment(first)] }, { id: 'later', role: 'user', content: 'later', timestamp: 2, attachments: [attachment(later)] })
  const options = { branchFromSessionId: parent.id, branchFromMessageId: 'first' }
  managed.isPrivate = true
  await expect(manager.createSession(workspace.id, options)).rejects.toThrow('requires authorization')
  managed.isPrivate = false
  runtime.getOrCreateAgent = async (session: any) => { session.agent = { ensureBranchReady: async () => {}, destroy: () => {} } }
  const branch = await manager.createSession(workspace.id, options)
  expect(readFileSync(join(root, 'sessions', branch.id, 'attachments', 'first.png'), 'utf8')).toBe('first')
  expect(() => readFileSync(join(root, 'sessions', branch.id, 'attachments', 'later.png'))).toThrow()
  expect(readFileSync(later, 'utf8')).toBe('later')
})
