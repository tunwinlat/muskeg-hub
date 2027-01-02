import { expect, it } from 'bun:test'
import { SessionManager } from './SessionManager'

it('refuses a direct create while server admission is closed, without silently creating an ordinary session', async () => {
  const manager = Object.create(SessionManager.prototype) as SessionManager
  await expect(manager.createSession('workspace', {
    windowsDirect: { provider: 'muse' }, llmConnection: 'fixture', model: 'fixture-model',
    permissionMode: 'allow-all', enabledSourceSlugs: [],
  })).rejects.toThrow('Windows direct session creation is unavailable')
})

it('binds pending direct controls to the initiating attachment and Stop cancels admission', async () => {
  const originalPlatform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try {
    const manager = Object.create(SessionManager.prototype) as any
    const managed = { id: 'session', windowsDirectRoute: { provider: 'codex', connectionSlug: 'c', model: 'm' },
      isProcessing: false, messageQueue: [] }
    const signal = new AbortController().signal
    const authority = { attachmentId: 'owner', signal, isCurrent: () => true }
    const other = { ...authority, attachmentId: 'other' }
    const pending = { context: {}, authority, cancel: new AbortController() }
    manager.sessions = new Map([['session', managed]])
    manager.pendingDirectAdmissions = new WeakMap([[managed, pending]])
    manager.nativeTurnOwners = new WeakMap()
    manager.matchesNativeRegistration = () => true
    manager.holdPendingReportQueue = () => {}
    expect(manager.canControlNativeTurn('session', authority as never)).toBe(true)
    expect(manager.canControlNativeTurn('session', other as never)).toBe(false)
    await manager.cancelProcessing('session', true)
    expect(pending.cancel.signal.aborted).toBe(true)
    expect(manager.canControlNativeTurn('session', authority as never)).toBe(false)
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  }
})
