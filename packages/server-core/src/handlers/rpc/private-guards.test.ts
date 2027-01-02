/**
 * Server-side Private enforcement on the RPC handlers (#14, #13 server part): each guarded RPC with
 * a locked and an unlocked connection, over a stand-in session manager and an injected unlock store.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import * as config from '@craft-agent/shared/config'
import { getSessionAttachmentsPath } from '@craft-agent/shared/sessions'
import type { ServerStatus, StoredAttachment } from '@craft-agent/core/types'
import type { HandlerFn, RequestContext, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { PRIVATE_UNLOCK_TTL_MS, PrivateUnlockStore } from '../../sessions/private-access'
import { registerSessionsHandlers } from './sessions'
import { registerFilesHandlers } from './files'
import { registerSettingsHandlers } from './settings'
import { registerServerHandlers } from './server'
import { registerPrWatchHandlers } from './pr-watch'

const tinyPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64')

const root = mkdtempSync(join(tmpdir(), 'private-guards-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function folder(id: string) {
  const path = join(root, 'sessions', id)
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'session.jsonl'), '{"type":"user","content":"SECRET"}\n')
  writeFileSync(join(path, 'notes.md'), 'SECRET notes')
  return path
}

function harness(getMetadata = async () => ({ width: 8, height: 8 }), processImage?: () => Promise<Buffer>) {
  let now = 5_000_000
  const store = new PrivateUnlockStore(() => now)
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const sessions = new Map<string, Record<string, unknown>>([
    ['priv', { id: 'priv', workspaceId: 'ws', workspaceName: 'W', name: 'SECRET name', preview: 'SECRET preview', isPrivate: true, lastMessageAt: 2, messages: [], isProcessing: true, sessionFolderPath: folder('priv') }],
    ['pub', { id: 'pub', workspaceId: 'ws', workspaceName: 'W', name: 'Public', preview: 'hello', lastMessageAt: 1, messages: [], isProcessing: false, sessionFolderPath: folder('pub') }],
  ])
  const calls: Array<{ method: string; args: unknown[] }> = []
  const record = (method: string, result?: unknown) => (...args: unknown[]) => { calls.push({ method, args }); return result }
  const pendingFolders: string[] = []
  let beforeBranchPublication = async () => {}
  let beforeSendAdmission = async () => {}
  const sessionManager = {
    async listSdkRecovery(workspaceId: string, allowed: () => boolean) { return allowed() ? [{ id: workspaceId }] : [] },
    async getSdkRecoveryStatus(workspaceId: string, id: string, allowed: () => boolean) { return allowed() ? { outcome: 'eligible', canAdopt: workspaceId === 'ws' && id === 'pub' } : { outcome: 'unavailable' } },
    async previewSdkRecovery(workspaceId: string, id: string, allowed: () => boolean) { if (!allowed()) throw new Error('Recovery is unavailable'); return { workspaceId, id } },
    async recoverSdkSession(workspaceId: string, id: string, allowed: () => boolean) { if (!allowed()) throw new Error('Recovery is unavailable'); return { sessionId: workspaceId + id, canAdopt: false } },
    async waitForSessionsLoaded() {},
    async waitForInit() {},
    getPendingBranchFolders: () => pendingFolders,
    getSessions: (workspaceId?: string) => [...sessions.values()].filter(s => !workspaceId || s.workspaceId === workspaceId).map(s => ({ ...s })),
    getSessionSnapshot: (id: string) => (sessions.has(id) ? { ...sessions.get(id)! } : null),
    async getSession(id: string) { calls.push({ method: 'getSession', args: [id] }); return sessions.has(id) ? { ...sessions.get(id)!, messages: ['SECRET'] } : null },
    getSessionPath: (id: string) => (sessions.get(id)?.sessionFolderPath as string | undefined) ?? null,
    async sendMessage(...args: unknown[]) {
      const context = args[8] as { authorizeAdmission?: () => void } | undefined
      context?.authorizeAdmission?.()
      await beforeSendAdmission()
      context?.authorizeAdmission?.()
      calls.push({ method: 'sendMessage', args: [args[0], args[1], args[4]] });
      (args[7] as (id: string) => void)('msg-1')
    },
    setSessionPrivate: record('setSessionPrivate'),
    cancelProcessing: record('cancelProcessing'),
    async setSessionPrivateStandard(_id: string, authorize: (workspaceId: string, slug: string, model: string) => void) {
      authorize('ws', 'fixture', 'fixture-model')
    },
    shareToViewer: record('shareToViewer', { success: true, url: 'https://share' }),
    updateShare: record('updateShare', { success: true }),
    revokeShare: record('revokeShare', { success: true }),
    archiveSession: record('archiveSession'),
    dismissFailedStatus: record('dismissFailedStatus', { dismissed: true }),
    refreshTitle: record('refreshTitle'),
    async continueSessionInNewSession(...args: unknown[]) { calls.push({ method: 'continueSessionInNewSession', args }); return { sessionId: 'continued' } },
    async createSession(workspaceId: string, options?: { isPrivate?: boolean; branchFromSessionId?: string }, internal?: { authorizeBranchSource?: (id: string) => void }) {
      calls.push({ method: 'createSession', args: [workspaceId, options] })
      if (options?.branchFromSessionId) {
        await beforeBranchPublication()
        internal?.authorizeBranchSource?.(options.branchFromSessionId)
      }
      const isPrivate = options?.isPrivate || sessions.get(options?.branchFromSessionId ?? '')?.isPrivate
      return { id: 'branch', workspaceId, isPrivate, messages: ['SECRET copy'] }
    },
    notifySessionCreated: record('notifySessionCreated'),
    async deleteSession(id: string) { calls.push({ method: 'deleteSession', args: [id] }) },
    renameSession: record('renameSession'),
    async exportSession() { calls.push({ method: 'exportSession', args: [] }); return { bundle: 'SECRET' } },
    async exportRemoteSessionTransfer() { calls.push({ method: 'exportRemoteSessionTransfer', args: [] }); return { summary: 'SECRET' } },
    getPendingPlanExecution: record('getPendingPlanExecution', { planPath: 'SECRET' }),
    getBackgroundTaskOutput: record('getBackgroundTaskOutput', { kind: 'text', text: 'SECRET' }),
    respondToPermission: record('respondToPermission', true),
    getProviderUsage: record('getProviderUsage', { used: 1 }),
    getSessionWorkingDirectory: () => undefined,
    getSessionBoundPrs: () => [],
    getSessionPrMonitors: () => ({}),
    getWorkspacesInfo: () => [{ id: 'ws', name: 'W', slug: 'w' }],
    getWorkspaceAutomationSummary: () => ({ automationCount: 0, schedulerRunning: false }),
    getActiveSessionsInfo: () => [
      { sessionId: 'priv', workspaceId: 'ws', workspaceName: 'W', title: 'SECRET name', status: 'processing', createdAt: 1 },
      { sessionId: 'pub', workspaceId: 'ws', workspaceName: 'W', title: 'Public', status: 'processing', createdAt: 1 },
    ],
  }
  const debugLogs: unknown[][] = []
  const log = { info() {}, warn() {}, error() {}, debug: (...args: unknown[]) => { debugLogs.push(args) } }
  const imageCalls: string[] = []
  const imageProcessor = {
    getMetadata,
    async process(input: string) { imageCalls.push(input); return processImage ? processImage() : Buffer.from('PIXELS') },
  }
  const deps = { sessionManager, platform: { logger: log, imageProcessor }, privateUnlocks: store } as unknown as HandlerDeps
  registerSessionsHandlers(server, deps)
  registerFilesHandlers(server, deps)
  registerSettingsHandlers(server, deps)
  registerServerHandlers(server, deps, { getConnectedClientCount: () => 0, serverId: 't', startedAt: 0 } as never)
  registerPrWatchHandlers(server, deps)

  const call = (clientId: string, channel: string, ...args: unknown[]) => {
    const handler = handlers.get(channel)
    if (!handler) throw new Error(`${channel} isn't registered`)
    const ctx: RequestContext = { clientId, workspaceId: 'ws', webContentsId: null }
    return Promise.resolve().then(() => handler(ctx, ...args))
  }
  const locked = async (promise: Promise<unknown>) => {
    const err = await promise.then(() => null, (e: unknown) => e as Error & { code?: string })
    expect(err).not.toBeNull()
    expect(err!.code).toBe('PRIVATE_LOCKED')
    expect(err!.message).toMatch(/\bPRIVATE_LOCKED\b/)
  }
  /** The call got past the Private guard (it may still fail for another reason). */
  const notLocked = async (promise: Promise<unknown>) => {
    const err = await promise.then(() => null, (e: unknown) => e as Error & { code?: string })
    expect(err?.code).not.toBe('PRIVATE_LOCKED')
  }
  const callContext = (ctx: RequestContext, channel: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(channel)!(ctx, ...args))
  return { call, callContext, calls, imageCalls, debugLogs, store, locked, notLocked, advance: (ms: number) => { now += ms }, sessions, sessionManager, pendingFolders, onBeforeSendAdmission: (fn: () => Promise<void>) => { beforeSendAdmission = fn }, onBeforeBranchPublication: (fn: () => Promise<void>) => { beforeBranchPublication = fn } }
}

const UNLOCKED = 'conn-unlocked'
const LOCKED = 'conn-locked'

function unlockedHarness() {
  const h = harness()
  h.store.unlock(UNLOCKED, 'ws')
  return h
}

describe('sessions:browserPaneAccess', () => {
  it('returns only IDs authorized on this remote connection and does not extend its unlock', async () => {
    const { call, store, advance, sessions } = unlockedHarness()
    const outside = sessions.get('pub')!
    sessions.set('outside', { ...outside, id: 'outside', workspaceId: 'outside-workspace' })
    store.unlock(LOCKED, 'outside-workspace')
    advance(PRIVATE_UNLOCK_TTL_MS - 1)
    const ids = ['priv', 'pub', 'missing', 'outside']
    expect(await call(LOCKED, RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS, ids)).toEqual(['pub'])
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS, ids)).toEqual(['priv', 'pub'])
    advance(1)
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS, ids)).toEqual(['pub'])
  })
})

describe('sessions:get', () => {
  it('redacts private sessions for a locked connection and returns them in full for an unlocked one', async () => {
    const { call } = unlockedHarness()
    const lockedList = await call(LOCKED, RPC_CHANNELS.sessions.GET) as Array<Record<string, unknown>>
    const priv = lockedList.find(s => s.id === 'priv')!
    expect(priv).toMatchObject({ id: 'priv', workspaceId: 'ws', isPrivate: true, privateLocked: true })
    expect(priv.name).toBeUndefined()
    expect(priv.preview).toBeUndefined()
    expect(priv.sessionFolderPath).toBeUndefined()
    expect(JSON.stringify(lockedList)).not.toContain('SECRET')
    // Non-private sessions are untouched
    expect(lockedList.find(s => s.id === 'pub')).toMatchObject({ name: 'Public', preview: 'hello' })
    expect(lockedList.find(s => s.id === 'pub')!.privateLocked).toBeUndefined()

    const unlockedList = await call(UNLOCKED, RPC_CHANNELS.sessions.GET) as Array<Record<string, unknown>>
    expect(unlockedList.find(s => s.id === 'priv')).toMatchObject({ name: 'SECRET name', preview: 'SECRET preview' })
    expect(unlockedList.find(s => s.id === 'priv')!.privateLocked).toBeUndefined()
  })
})

describe('sessions:getMetadata', () => {
  it('redacts for a locked connection only', async () => {
    const { call } = unlockedHarness()
    expect(await call(LOCKED, RPC_CHANNELS.sessions.GET_METADATA, 'priv')).toMatchObject({ id: 'priv', privateLocked: true })
    expect((await call(LOCKED, RPC_CHANNELS.sessions.GET_METADATA, 'priv') as Record<string, unknown>).name).toBeUndefined()
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.GET_METADATA, 'priv')).toMatchObject({ name: 'SECRET name' })
    expect(await call(LOCKED, RPC_CHANNELS.sessions.GET_METADATA, 'pub')).toMatchObject({ name: 'Public' })
    expect(await call(LOCKED, RPC_CHANNELS.sessions.GET_METADATA, 'missing')).toBeNull()
  })
})

describe('sessions:getMessages', () => {
  it('refuses a locked connection before loading anything; serves an unlocked one', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv'))
    expect(calls).toEqual([])
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv')).toMatchObject({ id: 'priv', messages: ['SECRET'] })
    expect(await call(LOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'pub')).toMatchObject({ id: 'pub' })
  })
})

describe('sessions:sendMessage', () => {
  it('preserves public-only admission while stripping server-owned options', async () => {
    const { call, calls } = unlockedHarness()
    const rawOptions = {
      publicSessionOnly: true,
      hidden: true,
      teamReport: { fromSessionId: 'synthetic-delegate' },
      optimisticMessageId: 'synthetic-message',
    }
    for (const client of [LOCKED, UNLOCKED]) {
      await expect(call(client, RPC_CHANNELS.sessions.SEND_MESSAGE, 'priv', 'test', undefined, undefined, rawOptions))
        .rejects.toThrow('Session not available')
    }
    expect(calls.filter(c => c.method === 'sendMessage')).toEqual([])

    expect(await call(LOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'pub', 'test', undefined, undefined, rawOptions))
      .toEqual({ accepted: true, messageId: 'msg-1' })
    expect(calls.find(c => c.method === 'sendMessage')?.args[2])
      .toEqual({ publicSessionOnly: true, optimisticMessageId: 'synthetic-message' })
  })

  for (const delivery of ['queue', 'steer'] as const) {
    it(`rechecks the caller's PIN entitlement before admitting an explicit ${delivery} with attachments`, async () => {
      const h = unlockedHarness()
      h.store.unlock(LOCKED, 'ws')
      h.store.unlock(UNLOCKED, 'other-workspace')
      const admitting = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      h.onBeforeSendAdmission(async () => {
        admitting.resolve()
        await resume.promise
      })
      const attachment = { type: 'image', mimeType: 'image/png', name: 'test.png', size: tinyPng.length, base64: tinyPng.toString('base64') }
      const send = () => h.call(UNLOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'priv', 'test', [attachment], undefined, { delivery })
      const pending = send()
      await admitting.promise
      h.store.lock(UNLOCKED, 'ws')
      resume.resolve()
      await h.locked(pending)
      expect(h.calls.filter(c => c.method === 'sendMessage')).toEqual([])

      h.store.unlock(UNLOCKED, 'ws')
      expect(await send()).toEqual({ accepted: true, messageId: 'msg-1' })
    })
  }

  it('refuses a locked connection before the message is persisted', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'priv', 'hi'))
    expect(calls.filter(c => c.method === 'sendMessage')).toEqual([])
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'priv', 'hi')).toEqual({ accepted: true, messageId: 'msg-1' })
    expect(await call(LOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'pub', 'hi')).toEqual({ accepted: true, messageId: 'msg-1' })
  })
})

describe('sessions:command', () => {
  it('does not let a locked client cancel a policy-managed queue', async () => {
    const { call, calls, locked, sessions } = unlockedHarness()
    sessions.get('priv')!.privacyMode = 'standard'
    await locked(call(LOCKED, RPC_CHANNELS.sessions.CANCEL, 'priv'))
    expect(calls).toEqual([])
    await call(UNLOCKED, RPC_CHANNELS.sessions.CANCEL, 'priv')
    expect(calls[0]).toEqual({ method: 'cancelProcessing', args: ['priv', undefined, 'user', undefined] })
  })
  it('setPrivate false (Move out of Private) needs an unlocked connection', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'setPrivate', isPrivate: false }))
    expect(calls).toEqual([])
    await call(UNLOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'setPrivate', isPrivate: false })
    expect(calls).toEqual([{ method: 'setSessionPrivate', args: ['priv', false, expect.any(Function)] }])
    // Boolean-only legacy moves remain available while policy admission is closed.
    await call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'pub', { type: 'setPrivate', isPrivate: true })
    expect(calls[1]).toEqual({ method: 'setSessionPrivate', args: ['pub', true, undefined] })
    await expect(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'pub', { type: 'setPrivate', isPrivate: true, privacyMode: 'standard' })).rejects.toThrow('Private policy')
  })

  it('share and updateShare need an unlocked connection; revokeShare and archive do not', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'shareToViewer' }))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'updateShare' }))
    expect(calls).toEqual([])
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'shareToViewer' })).toMatchObject({ success: true })
    await call(UNLOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'updateShare' })
    await call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'revokeShare' })
    await call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'archive' })
    expect(calls.map(c => c.method)).toEqual(['shareToViewer', 'updateShare', 'revokeShare', 'archiveSession'])
  })

  it('dismissFailedStatus needs an unlocked connection (a locked one never sees the session as failed)', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'dismissFailedStatus' }))
    expect(calls).toEqual([])
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'dismissFailedStatus', errorMessageId: 'e1' })).toEqual({ dismissed: true })
    // A caller-supplied extra field is not forwarded: the server keys the dismissal on its own state
    expect(calls).toEqual([{ method: 'dismissFailedStatus', args: ['priv'] }])
    // A public session needs no unlock
    await call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'pub', { type: 'dismissFailedStatus' })
    expect(calls[1]).toEqual({ method: 'dismissFailedStatus', args: ['pub'] })
  })

  it('refuses other content commands (refreshTitle, continueInNewSession, rename) by default', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'refreshTitle' }))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'continueInNewSession' }))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'rename', name: 'x' }))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'copyPath' }))
    expect(calls).toEqual([])
    await call(UNLOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'refreshTitle' })
    expect(calls.map(c => c.method)).toEqual(['refreshTitle'])
  })
})

describe('copies of a private session', () => {
  it('rechecks the request connection after a Private relock during branch preflight', async () => {
    using workspace = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'ws', name: 'W', slug: 'w', rootPath: root, createdAt: 0 })
    const h = unlockedHarness()
    h.onBeforeBranchPublication(async () => { h.store.lock(UNLOCKED, 'ws') })
    await h.locked(h.call(UNLOCKED, RPC_CHANNELS.sessions.CREATE, 'ws', { branchFromSessionId: 'priv', branchFromMessageId: 'm' }))
    expect(h.calls.map(call => call.method)).toEqual(['createSession'])
  })
  it('hides a newly pending folder while search or listing is in flight for locked and unlocked clients', async () => {
    for (const client of [LOCKED, UNLOCKED]) for (const channel of [RPC_CHANNELS.fs.SEARCH, RPC_CHANNELS.fs.LIST_DIRECTORY]) {
      const h = unlockedHarness()
      const candidate = folder(`candidate-${client}-${channel === RPC_CHANNELS.fs.SEARCH ? 'search' : 'listing'}`)
      let entered!: () => void
      let release!: () => void
      const waiting = new Promise<void>(resolve => { entered = resolve })
      const resume = new Promise<void>(resolve => { release = resolve })
      let checks = 0
      h.sessionManager.waitForSessionsLoaded = async () => { if (++checks === 3) { entered(); await resume } }
      const operation = channel === RPC_CHANNELS.fs.SEARCH
        ? h.call(client, channel, join(root, 'sessions'), 'candidate')
        : h.call(client, channel, join(root, 'sessions'))
      await waiting
      h.pendingFolders.push(candidate)
      release()
      const result = await operation as any
      const rows = Array.isArray(result) ? result : result.entries
      expect(rows.some((row: { path: string }) => row.path.startsWith(candidate))).toBe(false)
    }
  })
  it('rechecks a Private branch published while search or listing is in flight', async () => {
    for (const client of [LOCKED, UNLOCKED]) for (const channel of [RPC_CHANNELS.fs.SEARCH, RPC_CHANNELS.fs.LIST_DIRECTORY]) {
      const h = unlockedHarness()
      const id = `published-${client}-${channel === RPC_CHANNELS.fs.SEARCH ? 'search' : 'listing'}`
      const candidate = folder(id)
      h.pendingFolders.push(candidate)
      let entered!: () => void
      let release!: () => void
      const waiting = new Promise<void>(resolve => { entered = resolve })
      const resume = new Promise<void>(resolve => { release = resolve })
      let checks = 0
      h.sessionManager.waitForSessionsLoaded = async () => { if (++checks === 3) { entered(); await resume } }
      const operation = channel === RPC_CHANNELS.fs.SEARCH
        ? h.call(client, channel, join(root, 'sessions'), id)
        : h.call(client, channel, join(root, 'sessions'))
      await waiting
      h.sessions.set(id, { ...h.sessions.get('priv')!, id, sessionFolderPath: candidate })
      h.pendingFolders.length = 0
      release()
      const result = await operation as any
      const rows = Array.isArray(result) ? result : result.entries
      // A snapshot may conservatively hide an unlocked branch until the next request.
      if (client === LOCKED) expect(rows.some((row: { path: string }) => row.path.startsWith(candidate))).toBe(false)
    }
  })
  it('refuses malformed, absent, pending and cross-workspace branch sources at RPC admission', async () => {
    using workspace = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'ws', name: 'W', slug: 'w', rootPath: root, createdAt: 0 })
    const { call, calls, sessions, pendingFolders } = unlockedHarness()
    const request = (id: string) => call(UNLOCKED, RPC_CHANNELS.sessions.CREATE, 'ws', { branchFromSessionId: id, branchFromMessageId: 'm' })
    await expect(request('../bad')).rejects.toThrow()
    await expect(request('disk-only')).rejects.toThrow('Invalid branch source')
    sessions.set('foreign', { ...sessions.get('pub')!, id: 'foreign', workspaceId: 'other' })
    await expect(request('foreign')).rejects.toThrow('Invalid branch source')
    pendingFolders.push(sessions.get('pub')!.sessionFolderPath as string)
    await expect(request('pub')).rejects.toThrow('Invalid branch source')
    expect(calls).toEqual([])
  })
  it('branching a private session needs it unlocked, and the branch stays in Private', async () => {
    using workspace = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'ws', name: 'W', slug: 'w', rootPath: root, createdAt: 0 })
    const { call, calls, locked } = unlockedHarness()
    const branch = { branchFromSessionId: 'priv', branchFromMessageId: 'm1' }
    await locked(call(LOCKED, RPC_CHANNELS.sessions.CREATE, 'ws', branch))
    expect(calls).toEqual([])
    const created = await call(UNLOCKED, RPC_CHANNELS.sessions.CREATE, 'ws', branch) as Record<string, unknown>
    expect(created.isPrivate).toBe(true)
    expect(calls.map(c => c.method)).toEqual(['createSession', 'notifySessionCreated'])
    // A branch of a non-private session is left alone
    calls.length = 0
    await call(LOCKED, RPC_CHANNELS.sessions.CREATE, 'ws', { branchFromSessionId: 'pub', branchFromMessageId: 'm1' })
    expect(calls.map(c => c.method)).toEqual(['createSession', 'notifySessionCreated'])
  })

  it('continueInNewSession of a private session needs it unlocked and keeps the continuation in Private', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'continueInNewSession' }))
    expect(calls).toEqual([])
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.COMMAND, 'priv', { type: 'continueInNewSession' })).toEqual({ sessionId: 'continued' })
    expect(calls.map(c => c.method)).toEqual(['continueSessionInNewSession'])
  })

  it('binds an attached coding handoff to its original workspace and live attachment', async () => {
    const { callContext, calls } = unlockedHarness()
    const controller = new AbortController()
    const ctx: RequestContext = { clientId: UNLOCKED, workspaceId: 'ws', webContentsId: null,
      workspaceAttachment: { id: 'attached', signal: controller.signal } }
    await callContext(ctx, RPC_CHANNELS.sessions.COMMAND, 'pub', { type: 'continueInNewSession' })
    const authorize = calls.find(call => call.method === 'continueSessionInNewSession')!.args[2] as (id?: string) => void
    expect(() => authorize()).not.toThrow()
    ctx.workspaceId = 'other'
    expect(() => authorize()).toThrow('Workspace attachment required')
    ctx.workspaceId = 'ws'
    controller.abort()
    expect(() => authorize()).toThrow('Workspace attachment required')
  })
})

describe('other session reads', () => {
  it('notes, files, export, plan, background output and permission replies need an unlocked connection', async () => {
    const { call, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.GET_NOTES, 'priv'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.SET_NOTES, 'priv', 'overwrite'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.GET_FILES, 'priv'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.WATCH_FILES, 'priv'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.EXPORT, 'priv'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.EXPORT_REMOTE_TRANSFER, 'priv'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.GET_PENDING_PLAN_EXECUTION, 'priv'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.GET_BACKGROUND_TASK_OUTPUT, 'priv', 't1'))
    await locked(call(LOCKED, RPC_CHANNELS.sessions.RESPOND_TO_PERMISSION, 'priv', 'r1', true, false))
    await locked(call(LOCKED, RPC_CHANNELS.drafts.GET, 'priv'))
    await locked(call(LOCKED, RPC_CHANNELS.drafts.SET, 'priv', { text: 'x' }))

    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.GET_NOTES, 'priv')).toBe('SECRET notes')
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.EXPORT, 'priv')).toEqual({ bundle: 'SECRET' })
    expect(await call(LOCKED, RPC_CHANNELS.sessions.GET_NOTES, 'pub')).toBe('SECRET notes')
    await call(LOCKED, RPC_CHANNELS.sessions.UNWATCH_FILES)
    await call(UNLOCKED, RPC_CHANNELS.sessions.UNWATCH_FILES)
  })

  it('file reads inside a locked private session folder are refused (no reading session.jsonl directly)', async () => {
    const { call, locked, sessions } = unlockedHarness()
    const jsonl = join(sessions.get('priv')!.sessionFolderPath as string, 'session.jsonl')
    await locked(call(LOCKED, RPC_CHANNELS.file.READ, jsonl))
    await locked(call(LOCKED, RPC_CHANNELS.file.READ_BINARY, jsonl))
    await locked(call(LOCKED, RPC_CHANNELS.fs.LIST_DIRECTORY, sessions.get('priv')!.sessionFolderPath as string))
    await locked(call(LOCKED, RPC_CHANNELS.file.READ_ATTACHMENT, jsonl))
    // Reports "nothing" for any failure, as before
    expect(await call(LOCKED, RPC_CHANNELS.file.READ_USER_ATTACHMENT, jsonl)).toBeNull()
    expect(await call(UNLOCKED, RPC_CHANNELS.file.READ, jsonl)).toContain('SECRET')
    const pubJsonl = join(sessions.get('pub')!.sessionFolderPath as string, 'session.jsonl')
    expect(await call(LOCKED, RPC_CHANNELS.file.READ, pubJsonl)).toContain('SECRET')
  })

  it('previews: a locked connection is refused even when an unlocked one just cached the same file (guard before cache)', async () => {
    const { call, locked, imageCalls, sessions, advance } = unlockedHarness()
    const pic = join(sessions.get('priv')!.sessionFolderPath as string, 'pic.png')
    writeFileSync(pic, tinyPng)
    const preview = await call(UNLOCKED, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, pic, 64)
    expect(preview).toBe(`data:image/png;base64,${Buffer.from('PIXELS').toString('base64')}`)
    expect(await call(UNLOCKED, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, pic, 64)).toBe(preview)
    expect(imageCalls).toHaveLength(1) // second request served from the cache
    await locked(call(LOCKED, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, pic, 64))
    // The unlock lapsing makes the same, now-cached, request refused too
    advance(PRIVATE_UNLOCK_TTL_MS)
    await locked(call(UNLOCKED, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, pic, 64))
    expect(imageCalls).toHaveLength(1)
  })

  it('inline image previews: a locked connection is refused even when an unlocked one just cached the same file (guard before cache)', async () => {
    const { call, locked, imageCalls, sessions, advance } = unlockedHarness()
    const pic = join(sessions.get('priv')!.sessionFolderPath as string, 'inline.bmp')
    // The pixel cap reads the real header before the (mocked) processor runs: a minimal 4x4 BMP header
    // (BMP is re-encoded rather than passed through, so the mocked processor's output is what returns)
    const header = Buffer.alloc(54)
    header.write('BM', 0, 'latin1'); header.writeUInt32LE(40, 14); header.writeInt32LE(4, 18); header.writeInt32LE(4, 22)
    writeFileSync(pic, header)
    const preview = await call(UNLOCKED, RPC_CHANNELS.file.READ_IMAGE_PREVIEW, pic) as { dataUrl: string; sourceWidth: number }
    expect(preview.dataUrl).toBe(`data:image/png;base64,${Buffer.from('PIXELS').toString('base64')}`)
    expect(preview.sourceWidth).toBe(8)
    expect(await call(UNLOCKED, RPC_CHANNELS.file.READ_IMAGE_PREVIEW, pic)).toEqual(preview)
    expect(imageCalls).toHaveLength(1) // second request served from the cache
    await locked(call(LOCKED, RPC_CHANNELS.file.READ_IMAGE_PREVIEW, pic))
    await locked(call(LOCKED, RPC_CHANNELS.file.READ_IMAGE_PREVIEW, pic, 1280))
    // The unlock lapsing makes the same, now-cached, request refused too
    advance(PRIVATE_UNLOCK_TTL_MS)
    await locked(call(UNLOCKED, RPC_CHANNELS.file.READ_IMAGE_PREVIEW, pic))
    expect(imageCalls).toHaveLength(1)
  })

  it('file read debug log carries the extension, a keyed path id, size and timing, and a refused read logs nothing (#104)', async () => {
    const { call, locked, debugLogs, sessions } = unlockedHarness()
    const folderPath = sessions.get('priv')!.sessionFolderPath as string
    const pic = join(folderPath, 'pic.png')
    writeFileSync(pic, tinyPng)

    await locked(call(LOCKED, RPC_CHANNELS.file.READ_DATA_URL, pic))
    await locked(call(LOCKED, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, pic, 64))
    expect(debugLogs.filter(l => l[0] === '[file-read]')).toEqual([])

    const dataUrl = await call(UNLOCKED, RPC_CHANNELS.file.READ_DATA_URL, pic) as string
    await call(UNLOCKED, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, pic, 64)
    const reads = debugLogs.filter(l => l[0] === '[file-read]').map(l => l[1] as Record<string, unknown>)
    expect(reads.map(r => r.rpc)).toEqual(['readDataUrl', 'readPreviewDataUrl:64'])
    expect(reads[0]!.bytes).toBe(dataUrl.length)
    for (const r of reads) {
      expect(r.ext).toBe('.png')
      expect(r.id).toMatch(/^[0-9a-f]{10}$/)
      expect(r.file).toBeUndefined()
      expect(typeof r.ms).toBe('number')
      expect(typeof r.checkMs).toBe('number')
    }
    // Neither the folder (session id, workspace layout), the file name nor any content reaches the log
    const logged = JSON.stringify(debugLogs)
    expect(logged).not.toContain(folderPath)
    expect(logged).not.toContain('png-bytes')
    expect(logged).not.toContain(tinyPng.toString('base64'))
  })

  it('file read debug log never contains the file name, and repeat reads of one file share an id (#104)', async () => {
    const { call, debugLogs, sessions } = unlockedHarness()
    const folderPath = sessions.get('priv')!.sessionFolderPath as string
    const secretName = 'c0ffee00-1111-2222-3333-444455556666_Holiday Album Scan.png'
    const other = 'other-image.png'
    writeFileSync(join(folderPath, secretName), tinyPng)
    writeFileSync(join(folderPath, other), tinyPng)

    await call(UNLOCKED, RPC_CHANNELS.file.READ_DATA_URL, join(folderPath, secretName))
    await call(UNLOCKED, RPC_CHANNELS.file.READ_DATA_URL, join(folderPath, secretName))
    await call(UNLOCKED, RPC_CHANNELS.file.READ_PREVIEW_DATA_URL, join(folderPath, secretName), 64)
    await call(UNLOCKED, RPC_CHANNELS.file.READ_DATA_URL, join(folderPath, other))

    const logged = JSON.stringify(debugLogs)
    for (const part of [secretName, 'Holiday Album', 'Scan.png', 'c0ffee00', other, 'other-image', folderPath]) {
      expect(logged).not.toContain(part)
    }
    const reads = debugLogs.filter(l => l[0] === '[file-read]').map(l => l[1] as Record<string, unknown>)
    expect(reads).toHaveLength(4)
    expect(reads[0]!.id).toBe(reads[1]!.id)
    expect(reads[0]!.id).toBe(reads[2]!.id)
    expect(reads[3]!.id).not.toBe(reads[0]!.id)
  })

  it('fs:search never lists files of a locked private session', async () => {
    const { call } = unlockedHarness()
    const lockedHits = await call(LOCKED, RPC_CHANNELS.fs.SEARCH, root, 'notes') as Array<{ path: string }>
    expect(lockedHits.map(h => h.path).some(p => p.includes(join('sessions', 'priv')))).toBe(false)
    expect(lockedHits.map(h => h.path).some(p => p.includes(join('sessions', 'pub')))).toBe(true)
    const unlockedHits = await call(UNLOCKED, RPC_CHANNELS.fs.SEARCH, root, 'notes') as Array<{ path: string }>
    expect(unlockedHits.map(h => h.path).some(p => p.includes(join('sessions', 'priv')))).toBe(true)
    expect(await call(LOCKED, RPC_CHANNELS.fs.SEARCH, join(root, 'sessions', 'priv'), 'notes')).toEqual([])
  })

  it('omits private sessions from the active count until this connection unlocks', async () => {
    const { call } = unlockedHarness()
    const lockedStatus = await call(LOCKED, RPC_CHANNELS.server.GET_STATUS) as ServerStatus
    const unlockedStatus = await call(UNLOCKED, RPC_CHANNELS.server.GET_STATUS) as ServerStatus
    expect(lockedStatus.workspaces[0]?.activeSessions).toBe(1)
    expect(unlockedStatus.workspaces[0]?.activeSessions).toBe(2)
  })

  it('server:getActiveSessions omits private sessions for a locked connection', async () => {
    const { call } = unlockedHarness()
    const lockedInfo = await call(LOCKED, RPC_CHANNELS.server.GET_ACTIVE_SESSIONS) as Array<Record<string, unknown>>
    expect(lockedInfo.find(i => i.sessionId === 'priv')).toBeUndefined()
    expect(lockedInfo.find(i => i.sessionId === 'pub')!.title).toBe('Public')
    const unlockedInfo = await call(UNLOCKED, RPC_CHANNELS.server.GET_ACTIVE_SESSIONS) as Array<Record<string, unknown>>
    expect(unlockedInfo.find(i => i.sessionId === 'priv')!.title).toBe('SECRET name')
  })
})

describe('public-only attachment storage', () => {
  it('rolls back a rejected send after upload, using only server-recorded paths', async () => {
    const { call, sessions, onBeforeSendAdmission } = unlockedHarness()
    const workspace = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({
      id: 'ws', name: 'W', slug: 'w', rootPath: root, createdAt: 0,
    })
    try {
      const attachment = { type: 'image', mimeType: 'image/png', name: 'test.png', size: tinyPng.length, base64: tinyPng.toString('base64') }
      const options = { publicSessionOnly: true }
      sessions.set('upload', { id: 'upload', workspaceId: 'ws', sessionFolderPath: folder('upload') })
      const stored = await call(UNLOCKED, RPC_CHANNELS.file.STORE_ATTACHMENT, 'upload', attachment, options) as StoredAttachment

      // A different connection cannot claim or roll back the first connection's upload.
      await expect(call(LOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'upload', 'test', [attachment], [stored], options))
        .rejects.toThrow('Attachment not available.')
      const unrelated = join(root, 'sessions', 'upload', 'notes.md')
      const attachmentsDir = getSessionAttachmentsPath(root, 'upload')
      expect(readdirSync(attachmentsDir)).toContain(basename(stored.storedPath))
      sessions.get('upload')!.isPrivate = true

      // Even with a PIN unlock and forged paths the rejected send removes only its own upload.
      const forged = { ...stored, storedPath: unrelated, thumbnailPath: unrelated }
      await expect(call(UNLOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'upload', 'test', [attachment], [forged], options))
        .rejects.toThrow('Session not available.')
      expect(readdirSync(attachmentsDir)).not.toContain(basename(stored.storedPath))
      expect(readdirSync(attachmentsDir)).not.toContain(basename(stored.thumbnailPath!))
      expect(readdirSync(join(root, 'sessions', 'upload'))).toContain('notes.md')

      sessions.get('upload')!.isPrivate = false
      const kept = await call(UNLOCKED, RPC_CHANNELS.file.STORE_ATTACHMENT, 'upload', attachment, options) as StoredAttachment
      expect(await call(UNLOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'upload', 'accepted', [attachment], [kept], options))
        .toEqual({ accepted: true, messageId: 'msg-1' })
      sessions.get('upload')!.isPrivate = true
      await expect(call(UNLOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'upload', 'denied', [attachment], [kept], options))
        .rejects.toThrow('Session not available.')
      expect(readdirSync(attachmentsDir)).toContain(basename(kept.storedPath))

      sessions.get('upload')!.isPrivate = false
      const pending = await call(UNLOCKED, RPC_CHANNELS.file.STORE_ATTACHMENT, 'upload', attachment, options) as StoredAttachment
      onBeforeSendAdmission(async () => { sessions.get('upload')!.isPrivate = true })
      await expect(call(UNLOCKED, RPC_CHANNELS.sessions.SEND_MESSAGE, 'upload', 'denied', [attachment], [pending], { delivery: 'queue' }))
        .rejects.toThrow('Session not available.')
      expect(readdirSync(attachmentsDir)).not.toContain(basename(pending.storedPath))
      expect(readdirSync(attachmentsDir)).not.toContain(basename(pending.thumbnailPath!))
      expect(readdirSync(attachmentsDir)).toContain(basename(kept.storedPath))
    } finally {
      workspace.mockRestore()
    }
  })


  it('rechecks after asynchronous image inspection before writing to the session', async () => {
    const inspecting = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const { call, sessions, store } = harness(async () => {
      inspecting.resolve()
      await resume.promise
      return { width: 8, height: 8 }
    })
    store.unlock(UNLOCKED, 'ws')
    const workspace = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({
      id: 'ws', name: 'W', slug: 'w', rootPath: root, createdAt: 0,
    })
    try {
      const attachment = { type: 'image', mimeType: 'image/png', name: 'test.png', size: tinyPng.length, base64: tinyPng.toString('base64') }
      const options = { publicSessionOnly: true }
      const save = call(UNLOCKED, RPC_CHANNELS.file.STORE_ATTACHMENT, 'pub', attachment, options)
      await inspecting.promise
      sessions.get('pub')!.isPrivate = true
      resume.resolve()
      await expect(save).rejects.toThrow('Session not available.')
      const attachmentsDir = getSessionAttachmentsPath(root, 'pub')
      expect(readdirSync(attachmentsDir)).toEqual([])

      sessions.get('pub')!.isPrivate = false
      expect(await call(LOCKED, RPC_CHANNELS.file.STORE_ATTACHMENT, 'pub', attachment, options))
        .toMatchObject({ name: 'test.png', size: tinyPng.length })
      expect(readdirSync(attachmentsDir)).toHaveLength(2)
    } finally {
      workspace.mockRestore()
    }
  })
})

describe('recovery filesystem enumeration', () => {
  let previousConfig: string | undefined
  let profile: string
  let reserved: string

  beforeEach(() => {
    previousConfig = process.env.CRAFT_CONFIG_DIR
    profile = mkdtempSync(join(root, 'profile-'))
    reserved = join(profile, '.delegation-recovery')
    process.env.CRAFT_CONFIG_DIR = profile
  })

  afterEach(() => {
    if (previousConfig === undefined) delete process.env.CRAFT_CONFIG_DIR
    else process.env.CRAFT_CONFIG_DIR = previousConfig
  })

  it('refuses reserved bases and aliases before and after creation, with ordinary navigation available', async () => {
    const { call } = unlockedHarness()
    const alias = join(profile, 'browse-alias')
    const visible = join(profile, 'browse-folder')
    mkdirSync(visible)
    symlinkSync(visible, join(profile, 'browse-link'), 'dir')
    symlinkSync(reserved, alias, 'dir')
    writeFileSync(join(visible, 'browse.txt'), '')

    for (const created of [false, true]) {
      if (created) {
        mkdirSync(join(reserved, 'nested'), { recursive: true })
        writeFileSync(join(reserved, 'browse.txt'), '')
        symlinkSync(join(reserved, 'browse.txt'), join(profile, 'browse-file'))
      }

      for (const base of [reserved, alias, join(alias, 'nested')]) {
        expect(await call(UNLOCKED, RPC_CHANNELS.fs.SEARCH, base, '')).toEqual([])
        await expect(call(UNLOCKED, RPC_CHANNELS.fs.LIST_DIRECTORY, base))
          .rejects.toThrow('Directory is unavailable')
      }
      const results = await call(UNLOCKED, RPC_CHANNELS.fs.SEARCH, profile, 'browse') as Array<{ name: string }>
      expect(results.map(result => result.name).sort()).toEqual(['browse-folder', 'browse-link', 'browse.txt'])
      const listing = await call(UNLOCKED, RPC_CHANNELS.fs.LIST_DIRECTORY, profile) as { entries: Array<{ name: string }> }
      expect(listing.entries.map(entry => entry.name)).toEqual(['browse-folder', 'browse-link'])
    }
    expect(await call(UNLOCKED, RPC_CHANNELS.fs.SEARCH, visible, 'browse')).toHaveLength(1)
    expect(await call(UNLOCKED, RPC_CHANNELS.fs.LIST_DIRECTORY, visible)).toMatchObject({ parentPath: profile })
  })

  it('refuses a base that becomes reserved while its entries are in flight', async () => {
    for (const channel of [RPC_CHANNELS.fs.SEARCH, RPC_CHANNELS.fs.LIST_DIRECTORY]) {
      const { call, sessionManager } = unlockedHarness()
      profile = mkdtempSync(join(root, 'profile-'))
      reserved = join(profile, '.delegation-recovery')
      process.env.CRAFT_CONFIG_DIR = profile
      const base = mkdtempSync(join(root, 'browse-'))
      writeFileSync(join(base, 'browse.txt'), '')
      let checks = 0
      sessionManager.waitForSessionsLoaded = async () => {
        if (++checks === 3) symlinkSync(base, reserved, 'dir')
      }
      const result = call(UNLOCKED, channel, base, 'browse')
      if (channel === RPC_CHANNELS.fs.SEARCH) expect(await result).toEqual([])
      else await expect(result).rejects.toThrow('Directory is unavailable')
      expect(checks).toBeGreaterThanOrEqual(3)
    }
  })

  it('omits the operator fence and its alias from authenticated search', async () => {
    const { call } = unlockedHarness()
    const fence = join(profile, '.delegation-recovery-required')
    const visible = join(profile, 'browse-control.txt')
    const alias = join(profile, 'browse-fence.txt')
    writeFileSync(visible, '')
    symlinkSync(fence, alias)
    for (const provisioned of [false, true]) {
      if (provisioned) writeFileSync(fence, 'synthetic fence')
      expect(await call(UNLOCKED, RPC_CHANNELS.fs.SEARCH, fence, '')).toEqual([])
      expect(await call(UNLOCKED, RPC_CHANNELS.fs.SEARCH, alias, '')).toEqual([])
      const results = await call(UNLOCKED, RPC_CHANNELS.fs.SEARCH, profile, 'browse') as Array<{ name: string }>
      expect(results.map(result => result.name)).toEqual(['browse-control.txt'])
    }
  })

  it('drops candidates that become aliases of the reserved root after collection', async () => {
    for (const [channel, finalCheck] of [[RPC_CHANNELS.fs.SEARCH, 4], [RPC_CHANNELS.fs.LIST_DIRECTORY, 3]] as const) {
      const { call, sessionManager } = unlockedHarness()
      profile = mkdtempSync(join(root, 'profile-'))
      reserved = join(profile, '.delegation-recovery')
      process.env.CRAFT_CONFIG_DIR = profile
      const target = mkdtempSync(join(root, 'target-'))
      const ordinary = mkdtempSync(join(root, 'ordinary-'))
      symlinkSync(target, join(profile, 'browse-target'), 'dir')
      symlinkSync(ordinary, join(profile, 'browse-ordinary'), 'dir')
      let checks = 0
      sessionManager.waitForSessionsLoaded = async () => {
        if (++checks === finalCheck) symlinkSync(target, reserved, 'dir')
      }
      const result = await call(UNLOCKED, channel, profile, 'browse') as Array<{ name: string }> | { entries: Array<{ name: string }> }
      const rows = Array.isArray(result) ? result : result.entries
      expect(checks).toBeGreaterThanOrEqual(finalCheck)
      expect(rows.map(row => row.name)).toEqual(['browse-ordinary'])
    }
  })
})

describe('unlock lifetime', () => {
  it('two connections: only the one that unlocked can read', async () => {
    const { call, locked } = unlockedHarness()
    await call(UNLOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv')
    await locked(call(LOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv'))
  })

  it('expires after the TTL without use; each private access slides it', async () => {
    const { call, locked, advance } = unlockedHarness()
    advance(PRIVATE_UNLOCK_TTL_MS - 60_000)
    await call(UNLOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv')
    advance(PRIVATE_UNLOCK_TTL_MS - 60_000)
    await call(UNLOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv')
    advance(PRIVATE_UNLOCK_TTL_MS)
    await locked(call(UNLOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv'))
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.GET_METADATA, 'priv')).toMatchObject({ privateLocked: true })
  })

  it('image/file reads in an unlocked private session slide the unlock (#101): it does not lapse under an open session', async () => {
    const { call, locked, advance, sessions } = unlockedHarness()
    const jsonl = join(sessions.get('priv')!.sessionFolderPath as string, 'session.jsonl')
    // Only file reads for 3 x 20 minutes: the session RPCs are never called in between
    for (let i = 0; i < 3; i++) {
      advance(20 * 60_000)
      expect(await call(UNLOCKED, RPC_CHANNELS.file.READ, jsonl)).toContain('SECRET')
    }
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv')).toMatchObject({ id: 'priv' })
    // A read of a public session's file doesn't keep the private unlock alive
    const pubJsonl = join(sessions.get('pub')!.sessionFolderPath as string, 'session.jsonl')
    advance(PRIVATE_UNLOCK_TTL_MS - 60_000)
    await call(UNLOCKED, RPC_CHANNELS.file.READ, pubJsonl)
    advance(120_000)
    await locked(call(UNLOCKED, RPC_CHANNELS.file.READ, jsonl))
  })

  it('a file read never unlocks: an expired or never-unlocked connection stays refused', async () => {
    const { call, locked, advance, sessions } = unlockedHarness()
    const jsonl = join(sessions.get('priv')!.sessionFolderPath as string, 'session.jsonl')
    advance(PRIVATE_UNLOCK_TTL_MS)
    await locked(call(UNLOCKED, RPC_CHANNELS.file.READ, jsonl))
    await locked(call(UNLOCKED, RPC_CHANNELS.file.READ, jsonl))
    await locked(call(LOCKED, RPC_CHANNELS.file.READ, jsonl))
  })

  it('workspacePrivate:lock clears only the calling connection', async () => {
    const { call, locked, store } = unlockedHarness()
    store.unlock('conn-other', 'ws')
    await call(UNLOCKED, RPC_CHANNELS.workspace.PRIVATE_LOCK, 'ws')
    await locked(call(UNLOCKED, RPC_CHANNELS.sessions.GET_MESSAGES, 'priv'))
    expect(await call('conn-other', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv')).toMatchObject({ id: 'priv' })
    // Idempotent, and junk input locks nothing else
    await call(UNLOCKED, RPC_CHANNELS.workspace.PRIVATE_LOCK, 'ws')
    await call('conn-other', RPC_CHANNELS.workspace.PRIVATE_LOCK, undefined)
    expect(store.isUnlocked('conn-other', 'ws')).toBe(true)
  })
})

describe('sessions:delete', () => {
  it('a locked connection cannot delete a private session; an unlocked one can', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.DELETE, 'priv'))
    expect(calls).toEqual([])
    await call(UNLOCKED, RPC_CHANNELS.sessions.DELETE, 'priv')
    await call(LOCKED, RPC_CHANNELS.sessions.DELETE, 'pub')
    expect(calls).toEqual([{ method: 'deleteSession', args: ['priv'] }, { method: 'deleteSession', args: ['pub'] }])
  })
})

describe('sessions:getProviderUsage', () => {
  it('refuses a locked connection for a private session', async () => {
    const { call, calls, locked } = unlockedHarness()
    await locked(call(LOCKED, RPC_CHANNELS.sessions.GET_PROVIDER_USAGE, 'priv'))
    expect(calls).toEqual([])
    expect(await call(UNLOCKED, RPC_CHANNELS.sessions.GET_PROVIDER_USAGE, 'priv')).toEqual({ used: 1 })
    expect(await call(LOCKED, RPC_CHANNELS.sessions.GET_PROVIDER_USAGE, 'pub')).toEqual({ used: 1 })
  })
})

describe('prWatch', () => {
  const PR_CALLS: Array<[string, unknown[]]> = [
    [RPC_CHANNELS.prWatch.SUBSCRIBE, []],
    [RPC_CHANNELS.prWatch.REFRESH, []],
    [RPC_CHANNELS.prWatch.GET_DETAILS, ['pr-1']],
    [RPC_CHANNELS.prWatch.BIND, ['owner/repo#1']],
    [RPC_CHANNELS.prWatch.UNBIND, ['owner/repo#1']],
    [RPC_CHANNELS.prWatch.SET_AUTO_MERGE, ['owner/repo#1', true]],
    [RPC_CHANNELS.prWatch.SET_AUTO_FIX, ['pr-1', true]],
  ]

  it('refuses every per-session PR call on a private session from a locked connection', async () => {
    const { call, locked } = unlockedHarness()
    for (const [channel, args] of PR_CALLS) await locked(call(LOCKED, channel, 'priv', ...args))
  })

  it('lets an unlocked connection through, and any connection for a non-private session', async () => {
    const { call, notLocked } = unlockedHarness()
    // Calls that stay in memory here (no git or GitHub): subscribe, details, bind, auto-fix
    const safe = PR_CALLS.filter(([channel]) => channel !== RPC_CHANNELS.prWatch.UNBIND && channel !== RPC_CHANNELS.prWatch.SET_AUTO_MERGE && channel !== RPC_CHANNELS.prWatch.REFRESH)
    for (const [channel, args] of safe) {
      await notLocked(call(UNLOCKED, channel, 'priv', ...args))
      await notLocked(call(LOCKED, channel, 'pub', ...args))
    }
    expect(await call(UNLOCKED, RPC_CHANNELS.prWatch.SUBSCRIBE, 'priv')).toMatchObject({ subscriptionId: null })
  })
})


describe('session file previews', () => {
  let workspaceSpy: ReturnType<typeof spyOn>
  beforeEach(() => {
    workspaceSpy = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'ws', name: 'W', slug: 'w', rootPath: root, createdAt: 0 })
  })
  afterEach(() => workspaceSpy.mockRestore())

  it('refuses session roots redirected to private or other workspace folders', async () => {
    const h = harness()
    const privateDir = h.sessions.get('priv')!.sessionFolderPath as string
    const otherDir = join(root, 'other-workspace', 'sessions', 'other')
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(join(privateDir, 'redirect-private.png'), tinyPng)
    writeFileSync(join(otherDir, 'redirect-other.png'), tinyPng)
    for (const [id, target, name] of [['redirect-private', privateDir, 'redirect-private.png'], ['redirect-other', otherDir, 'redirect-other.png']]) {
      const path = join(root, 'sessions', id)
      symlinkSync(target, path, 'dir')
      h.sessions.set(id, { id, workspaceId: 'ws', sessionFolderPath: path })
      await expect(h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, id, name)).rejects.toThrow('File not found')
    }
  })

  it('refuses a redirected workspace sessions directory', async () => {
    const h = harness()
    const workspaceRoot = join(root, 'redirected-workspace')
    mkdirSync(workspaceRoot, { recursive: true })
    symlinkSync(join(root, 'sessions'), join(workspaceRoot, 'sessions'), 'dir')
    workspaceSpy.mockReturnValue({ id: 'ws', name: 'W', slug: 'w', rootPath: workspaceRoot, createdAt: 0 })
    h.sessions.get('pub')!.sessionFolderPath = join(workspaceRoot, 'sessions', 'pub')
    writeFileSync(join(root, 'sessions', 'pub', 'redirected-ancestor.png'), tinyPng)
    await expect(h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'pub', 'redirected-ancestor.png')).rejects.toThrow('File not found')
  })

  it('refuses hardlinked images while allowing single-link images', async () => {
    const h = harness()
    const privateDir = h.sessions.get('priv')!.sessionFolderPath as string
    const publicDir = h.sessions.get('pub')!.sessionFolderPath as string
    writeFileSync(join(privateDir, 'hard-source.png'), tinyPng)
    linkSync(join(privateDir, 'hard-source.png'), join(publicDir, 'hard-link.png'))
    writeFileSync(join(publicDir, 'single-link.png'), tinyPng)
    await expect(h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'pub', 'hard-link.png')).rejects.toThrow('File not found')
    expect(await h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'pub', 'single-link.png')).toBe('data:image/png;base64,UElYRUxT')
  })

  for (const mode of ['relock', 'private flip'] as const) {
    it(`rechecks access after render when ${mode} occurs`, async () => {
      let started!: () => void
      let finish!: () => void
      const rendering = new Promise<void>(resolve => { started = resolve })
      const released = new Promise<void>(resolve => { finish = resolve })
      const h = harness(undefined, async () => { started(); await released; return Buffer.from('PIXELS') })
      const id = mode === 'relock' ? 'priv' : 'pub'
      const client = mode === 'relock' ? UNLOCKED : LOCKED
      if (mode === 'relock') h.store.unlock(client, 'ws')
      writeFileSync(join(h.sessions.get(id)!.sessionFolderPath as string, `deferred-${mode}.png`), tinyPng)
      const result = h.call(client, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, id, `deferred-${mode}.png`)
      await rendering
      if (mode === 'relock') h.store.lock(client, 'ws')
      else h.sessions.get(id)!.isPrivate = true
      finish()
      await h.locked(result)
    })
  }

  it('rechecks access when the connection relocks while the verified handle closes', async () => {
    let rendered = false
    let relocked = false
    const h = harness(undefined, async () => { rendered = true; return Buffer.from('PIXELS') })
    h.store.unlock(UNLOCKED, 'ws')
    const imagePath = join(h.sessions.get('priv')!.sessionFolderPath as string, 'relock-on-close.png')
    writeFileSync(imagePath, tinyPng)
    const sample = await open(imagePath, 'r')
    const handlePrototype = Object.getPrototypeOf(sample)
    const close = handlePrototype.close
    await sample.close()
    const closeSpy = spyOn(handlePrototype, 'close').mockImplementation(async function (this: typeof sample) {
      if (rendered && !relocked) {
        relocked = true
        h.store.lock(UNLOCKED, 'ws')
      }
      return close.call(this)
    })
    try {
      await h.locked(h.call(UNLOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'priv', 'relock-on-close.png'))
      expect(relocked).toBe(true)
    } finally {
      closeSpy.mockRestore()
    }
  })
  it('returns the same locked error for an existing and a missing file', async () => {
    const h = harness()
    writeFileSync(join(h.sessions.get('priv')!.sessionFolderPath as string, 'locked.png'), tinyPng)
    const error = (name: string) => h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'priv', name).then(() => null, e => e as Error)
    const existing = await error('locked.png')
    const missing = await error('missing.png')
    expect(existing).not.toBeNull()
    expect(existing!.constructor).toBe(missing!.constructor)
    expect(existing!.message).toBe(missing!.message)
    await h.locked(Promise.reject(existing))
  })

  it('refuses a previously unlocked client after relocking, with the cache warm', async () => {
    const h = unlockedHarness()
    writeFileSync(join(h.sessions.get('priv')!.sessionFolderPath as string, 'relock.png'), tinyPng)
    const preview = () => h.call(UNLOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'priv', 'relock.png')
    expect(await preview()).toBe('data:image/png;base64,UElYRUxT')
    h.store.lock(UNLOCKED, 'ws')
    await h.locked(preview())
  })

  it('refuses absolute paths, backslashes and drive-letter paths', async () => {
    const h = unlockedHarness()
    const dir = h.sessions.get('priv')!.sessionFolderPath as string
    writeFileSync(join(dir, 'absolute.png'), tinyPng)
    for (const path of [join(dir, 'absolute.png'), 'folder\\image.png', 'C:image.png']) {
      await expect(h.call(UNLOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'priv', path)).rejects.toThrow('File not found')
    }
  })

  it('refuses an intermediate directory symlink to a file outside the session', async () => {
    const h = unlockedHarness()
    const home = join(root, 'fake-home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'outside.png'), tinyPng)
    const dir = h.sessions.get('priv')!.sessionFolderPath as string
    symlinkSync(home, join(dir, 'outside-dir'), 'dir')
    await expect(h.call(UNLOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'priv', 'outside-dir/outside.png')).rejects.toThrow('File not found')
  })

  it('refuses an unsupported session preview before either processor method', async () => {
    let metadataCalls = 0
    const h = harness(async () => { metadataCalls++; return { width: 1, height: 1 } })
    const path = join(h.sessions.get('pub')!.sessionFolderPath as string, 'unsupported.bin')
    writeFileSync(path, 'not an image')
    await expect(h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'pub', 'unsupported.bin')).rejects.toThrow('File not found')
    expect(metadataCalls).toBe(0)
    expect(h.imageCalls).toHaveLength(0)
  })

  it('lets a locked client preview a public session file', async () => {
    const h = harness()
    writeFileSync(join(h.sessions.get('pub')!.sessionFolderPath as string, 'public.png'), tinyPng)
    expect(await h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'pub', 'public.png')).toBe('data:image/png;base64,UElYRUxT')
  })

  it('returns slash-separated paths for nested session files', async () => {
    const h = unlockedHarness()
    const dir = h.sessions.get('priv')!.sessionFolderPath as string
    mkdirSync(join(dir, 'nested'), { recursive: true })
    writeFileSync(join(dir, 'nested', 'image.png'), tinyPng)
    const files = await h.call(UNLOCKED, RPC_CHANNELS.sessions.GET_FILES, 'priv') as Array<{ name: string; children?: Array<{ name: string; relativePath: string }> }>
    expect(files.find(f => f.name === 'nested')?.children?.find(f => f.name === 'image.png')?.relativePath).toBe('nested/image.png')
  })

  it('hides delegation wait snapshots and temporary files from session files and preview', async () => {
    const h = harness()
    const dir = h.sessions.get('pub')!.sessionFolderPath as string
    const names = ['session.jsonl.team-wait', 'session.jsonl.team-wait.123.abcdef.tmp']
    for (const name of names) writeFileSync(join(dir, name), 'internal wait membership')
    const files = await h.call(LOCKED, RPC_CHANNELS.sessions.GET_FILES, 'pub') as Array<{ name: string }>
    expect(files.some(file => names.includes(file.name))).toBe(false)
    for (const name of names) await expect(h.call(LOCKED, RPC_CHANNELS.sessions.READ_FILE_PREVIEW, 'pub', name)).rejects.toThrow('File not found')
  })

  it('enforces session, workspace, private lock and path boundaries even on a cache hit', async () => {
    const h = unlockedHarness()
    const dir = h.sessions.get('priv')!.sessionFolderPath as string
    writeFileSync(join(dir, 'image.png'), tinyPng)
    symlinkSync(join(root, 'sessions', 'pub', 'notes.md'), join(dir, 'escape.png'))
    const rpc = RPC_CHANNELS.sessions.READ_FILE_PREVIEW
    const preview = await h.call(UNLOCKED, rpc, 'priv', 'image.png')
    expect(preview).toBe('data:image/png;base64,UElYRUxT')
    await h.locked(h.call(LOCKED, rpc, 'priv', 'image.png'))
    h.sessions.set('other', { ...h.sessions.get('priv')!, id: 'other', workspaceId: 'other' })
    for (const [id, path] of [['missing', 'image.png'], ['other', 'image.png'], ['priv', '../pub/notes.md'], ['priv', 'escape.png'], ['priv', 'session.jsonl'], ['priv', 'absent.png']]) {
      await expect(h.call(UNLOCKED, rpc, id, path)).rejects.toThrow('File not found')
    }
    const files = await h.call(UNLOCKED, RPC_CHANNELS.sessions.GET_FILES, 'priv') as Array<{ name: string; relativePath: string }>
    expect(files.find(f => f.name === 'image.png')?.relativePath).toBe('image.png')
  })
})


describe('SDK recovery transport', () => {
  it('scopes the workspace and private unlock to the calling connection', async () => {
    const h = harness()
    h.store.unlock(UNLOCKED, 'ws')
    h.store.unlock(LOCKED, 'other')
    await expect(h.callContext({ clientId: UNLOCKED, workspaceId: null, webContentsId: null }, RPC_CHANNELS.sessions.LIST_SDK_RECOVERY)).rejects.toThrow('Workspace unavailable')
    expect(await h.call(UNLOCKED, RPC_CHANNELS.sessions.LIST_SDK_RECOVERY, 'other')).toEqual([{ id: 'ws' }])
    expect(await h.call(LOCKED, RPC_CHANNELS.sessions.LIST_SDK_RECOVERY)).toEqual([])
    expect(await h.call(LOCKED, RPC_CHANNELS.sessions.GET_SDK_RECOVERY_STATUS, 'priv')).toEqual({ outcome: 'unavailable' })
    expect(await h.call(UNLOCKED, RPC_CHANNELS.sessions.GET_SDK_RECOVERY_STATUS, 'pub', 'other')).toEqual({ outcome: 'eligible', canAdopt: true })
    await expect(h.call(UNLOCKED, RPC_CHANNELS.sessions.GET_SDK_RECOVERY_STATUS, null)).rejects.toThrow('Invalid session ID')
    await expect(h.call(LOCKED, RPC_CHANNELS.sessions.PREVIEW_SDK_RECOVERY, 'x')).rejects.toThrow('Recovery is unavailable')
    expect(await h.call(UNLOCKED, RPC_CHANNELS.sessions.RECOVER_SDK_SESSION, 'x')).toEqual({ sessionId: 'wsx', canAdopt: false })
    h.store.lock(UNLOCKED, 'ws')
    await expect(h.call(UNLOCKED, RPC_CHANNELS.sessions.RECOVER_SDK_SESSION, 'x')).rejects.toThrow('Recovery is unavailable')
  })
})
