import { describe, expect, it } from 'bun:test'
import { tmpdir } from 'node:os'
import { SessionManager, createManagedSession, type ManagedSession } from './SessionManager'

function fixture() {
  const manager = new SessionManager()
  manager.setEventSink(() => {})
  const runtime = manager as any
  const managed = createManagedSession(
    { id: 'session', name: 'Session' },
    { id: 'workspace', name: 'Workspace', slug: 'workspace', rootPath: tmpdir(), createdAt: 1 },
    { messagesLoaded: true },
  )
  runtime.sessions.set(managed.id, managed)
  managed.lastSentMessage = 'original request'
  managed.messages = [{ id: 'original', role: 'user', content: 'original request', timestamp: 1 }]
  managed.lastSentMessageIds = ['original']
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const calls: string[] = []
  const agent = {
    getSessionId: () => 'sdk-session',
    dispose: () => { throw new Error('async disposal must be preferred') },
    disposeForRestart: async () => { calls.push('dispose-start'); entered.resolve(); await release.promise; calls.push('dispose-end') },
  } as unknown as NonNullable<ManagedSession['agent']>
  managed.agent = agent
  runtime.sendAdmittedMessage = async (_end: unknown, _id: string, message: string) => { calls.push(message) }
  runtime.onProcessingStopped = async () => {}
  return { runtime, managed, agent, entered, release, calls }
}

describe('auth retry disposal and admission', () => {
  it('does not dispose or replay a retry stopped before it enters admission', async () => {
    const f = fixture()
    const earlier = f.runtime.reserveAdmission(f.managed.id)
    expect(f.runtime.attemptAuthRetry(f.managed.id, f.managed, f.managed.workspace.id)).toBe(true)
    const after = f.runtime.sendInSlot(f.runtime.reserveAdmission(f.managed.id), async () => {})
    f.managed.stopRequested = true
    f.managed.stopEpoch = (f.managed.stopEpoch ?? 0) + 1
    earlier.release()
    await after
    expect(f.calls).toEqual([])
    expect(f.managed.agent).toBe(f.agent)
    expect(f.managed.messages.map(message => message.id)).toEqual(['original'])
  })

  it('waits for old agent disposal before retrying, and reserves ahead of a later send', async () => {
    const f = fixture()
    expect(f.runtime.attemptAuthRetry(f.managed.id, f.managed, f.managed.workspace.id)).toBe(true)
    const later = f.runtime.sendInSlot(f.runtime.reserveAdmission(f.managed.id), async () => { f.calls.push('later send') })
    await f.entered.promise
    expect(f.calls).toEqual(['dispose-start'])
    expect(f.managed.agent).toBe(f.agent)
    f.release.resolve()
    await later
    expect(f.calls).toEqual(['dispose-start', 'dispose-end', 'original request', 'later send'])
    expect(f.managed.sdkSessionId).toBe('sdk-session')
    expect(f.managed.messages).toEqual([])
  })

  it('drains the captured source server and pool after the old agent before retrying', async () => {
    const f = fixture()
    const serverEntered = Promise.withResolvers<void>()
    const serverRelease = Promise.withResolvers<void>()
    const poolEntered = Promise.withResolvers<void>()
    const poolRelease = Promise.withResolvers<void>()
    const server = { stop: async () => { f.calls.push('server-start'); serverEntered.resolve(); await serverRelease.promise; f.calls.push('server-end') } }
    const pool = { disconnectAll: async () => { f.calls.push('pool-start'); poolEntered.resolve(); await poolRelease.promise; f.calls.push('pool-end') } }
    f.managed.poolServer = server as never
    f.managed.mcpPool = pool as never

    expect(f.runtime.attemptAuthRetry(f.managed.id, f.managed, f.managed.workspace.id)).toBe(true)
    const after = f.runtime.sendInSlot(f.runtime.reserveAdmission(f.managed.id), async () => {})
    await f.entered.promise
    expect(f.calls).toEqual(['dispose-start'])
    f.release.resolve()
    await serverEntered.promise
    expect(f.calls).toEqual(['dispose-start', 'dispose-end', 'server-start'])
    serverRelease.resolve()
    await poolEntered.promise
    expect(f.calls).toEqual(['dispose-start', 'dispose-end', 'server-start', 'server-end', 'pool-start'])
    poolRelease.resolve()
    await after
    expect(f.calls).toEqual(['dispose-start', 'dispose-end', 'server-start', 'server-end', 'pool-start', 'pool-end', 'original request'])
    expect(f.managed.poolServer).toBeUndefined()
    expect(f.managed.mcpPool).toBeUndefined()
  }, 10_000)

  it('disposes captured source resources without touching a replacement runtime', async () => {
    const f = fixture()
    f.managed.poolServer = { stop: async () => { f.calls.push('old server') } } as never
    f.managed.mcpPool = { disconnectAll: async () => { f.calls.push('old pool') } } as never
    expect(f.runtime.attemptAuthRetry(f.managed.id, f.managed, f.managed.workspace.id)).toBe(true)
    const after = f.runtime.sendInSlot(f.runtime.reserveAdmission(f.managed.id), async () => {})
    await f.entered.promise
    const replacementAgent = {} as never
    const replacementServer = { stop: async () => { f.calls.push('replacement server') } } as never
    const replacementPool = { disconnectAll: async () => { f.calls.push('replacement pool') } } as never
    f.managed.agent = replacementAgent
    f.managed.poolServer = replacementServer
    f.managed.mcpPool = replacementPool
    f.release.resolve()
    await after
    expect(f.calls).toEqual(['dispose-start', 'dispose-end', 'old server', 'old pool'])
    expect(f.managed.agent).toBe(replacementAgent)
    expect(f.managed.poolServer).toBe(replacementServer)
    expect(f.managed.mcpPool).toBe(replacementPool)
    expect(f.managed.messages.map(message => message.id)).toEqual(['original'])
  })

  it.each(['stop', 'generation', 'agent', 'session'] as const)(
    'does not replay when %s changes while disposal is pending', async (change) => {
      const f = fixture()
      expect(f.runtime.attemptAuthRetry(f.managed.id, f.managed, f.managed.workspace.id)).toBe(true)
      const after = f.runtime.sendInSlot(f.runtime.reserveAdmission(f.managed.id), async () => {})
      await f.entered.promise
      const replacement = {} as never
      if (change === 'stop') { f.managed.stopRequested = true; f.managed.stopEpoch = (f.managed.stopEpoch ?? 0) + 1 }
      if (change === 'generation') f.managed.processingGeneration++
      if (change === 'agent') f.managed.agent = replacement
      if (change === 'session') f.runtime.sessions.delete(f.managed.id)
      f.release.resolve()
      await after
      expect(f.calls).toEqual(['dispose-start', 'dispose-end'])
      expect(f.managed.messages.map(message => message.id)).toEqual(['original'])
      if (change === 'agent') expect(f.managed.agent).toBe(replacement)
    },
  )
})
