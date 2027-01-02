import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const oldConfigDir = process.env.CRAFT_CONFIG_DIR
const fixtureConfigDir = mkdtempSync(join(tmpdir(), 'handoff-config-'))
process.env.CRAFT_CONFIG_DIR = fixtureConfigDir
copyFileSync(join(import.meta.dir, '../../../../apps/electron/resources/config-defaults.json'), join(fixtureConfigDir, 'config-defaults.json'))
const { saveSession } = await import('../../../shared/src/sessions/storage.ts')
const { SessionManager, createManagedSession } = await import('./SessionManager.ts')
const { PiAgent } = await import('../../../shared/src/agent/pi-agent.ts')
afterAll(() => {
  if (oldConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR
  else process.env.CRAFT_CONFIG_DIR = oldConfigDir
  rmSync(fixtureConfigDir, { recursive: true, force: true })
})

// "Continue in a new session" (Coding mode switch): the summary of the earlier conversation is a
// model call that takes seconds, so the new session opens at once and gets the summary in the
// background; its first turn waits for it (bounded).
describe('handoff summary in the background', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof SessionManager>
  const workspace = () => ({ id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() })
  const sessions = () => (sm as unknown as { sessions: Map<string, ReturnType<typeof createManagedSession>> }).sessions

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-handoff-summary-'))
    sm = new SessionManager()
    sm.setEventSink(() => {})
    // Hermetic: the real pre-turn checks read the developer's decision-layer settings.
    ;(sm as any).startPreTurnDecisions = async () => ({ thinkingOverride: null, suggestionHint: null })
  })

  afterEach(async () => {
    await sm.flushAllSessions()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
  }

  /** A session whose fake agent records the summary it would read when its turn runs. */
  async function sessionWithAgent(id: string) {
    const managed = createManagedSession({ id, name: 'handoff test' }, workspace() as never, { messagesLoaded: true })
    sessions().set(id, managed)
    await saveSession({ id, workspaceRootPath: tmpRoot, createdAt: 1, lastUsedAt: 1, messages: [], tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } } as any)
    const turns: Array<{ message: string; summary?: string }> = []
    ;(sm as any).getOrCreateAgent = async () => ({
      getModel: () => 'claude-sonnet-4-6',
      setAllSources: () => {},
      getSessionId: () => 'sdk-session',
      // BaseAgent.chat reads the summary through getTransferredSessionSummary while the turn runs
      chat: async function* (message: string) {
        turns.push({ message, summary: managed.transferredSessionSummaryApplied ? undefined : managed.transferredSessionSummary })
        yield { type: 'complete' }
      },
    })
    return { managed, turns }
  }

  it('continues in a new session at once and attaches the summary when it is ready', async () => {
    const source = createManagedSession({ id: 'source', name: 'source' }, workspace() as never, { messagesLoaded: true })
    sessions().set('source', source)
    const target = createManagedSession({ id: 'target', name: 'target' }, workspace() as never, { messagesLoaded: true })
    ;(sm as any).createSession = async () => { sessions().set('target', target); return { id: 'target' } }
    const summary = deferred<string | null>()
    ;(sm as any).generateSessionHandoffSummary = () => summary.promise

    expect(await sm.continueSessionInNewSession('source', true)).toEqual({ sessionId: 'target' })
    const pending = target.pendingHandoffSummary
    expect(pending).toBeDefined()
    expect(target.transferredSessionSummary).toBeUndefined()

    summary.resolve('The user is adding a recursive repo scan.')
    await pending
    expect(target.transferredSessionSummary).toBe('The user is adding a recursive repo scan.')
    expect(target.transferredSessionSummaryApplied).toBe(false)
    expect(target.pendingHandoffSummary).toBeUndefined()
  })

  it('starts the new session without a summary when generating one fails', async () => {
    const source = createManagedSession({ id: 'source', name: 'source' }, workspace() as never, { messagesLoaded: true })
    sessions().set('source', source)
    const target = createManagedSession({ id: 'target', name: 'target' }, workspace() as never, { messagesLoaded: true })
    ;(sm as any).createSession = async () => { sessions().set('target', target); return { id: 'target' } }
    ;(sm as any).generateSessionHandoffSummary = async () => { throw new Error('mini model unavailable') }

    await sm.continueSessionInNewSession('source', true)
    await target.pendingHandoffSummary
    expect(target.transferredSessionSummary).toBeUndefined()
    expect(target.pendingHandoffSummary).toBeUndefined()
  })

  it('makes the first turn wait for a summary that is still being generated', async () => {
    const { managed, turns } = await sessionWithAgent('continued')
    const summary = deferred<void>()
    managed.pendingHandoffSummary = summary.promise.then(() => { managed.transferredSessionSummary = 'Earlier: picked the scan roots.' })

    const sending = sm.sendMessage(managed.id, 'carry on')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(turns).toHaveLength(0)

    summary.resolve()
    await sending
    expect(turns).toEqual([{ message: 'carry on', summary: 'Earlier: picked the scan roots.' }])
  })

  it('starts the first turn without the summary after the wait limit', async () => {
    const { managed, turns } = await sessionWithAgent('slow-summary')
    ;(sm as any).handoffSummaryWaitMs = 20
    managed.pendingHandoffSummary = new Promise<void>(() => {})

    await sm.sendMessage(managed.id, 'carry on')
    expect(turns).toEqual([{ message: 'carry on', summary: undefined }])
  })

  it('does not attach a summary that arrives after the first-turn wait expires', async () => {
    const source = createManagedSession({ id: 'source-late' }, workspace() as never, { messagesLoaded: true })
    const target = createManagedSession({ id: 'target-late' }, workspace() as never, { messagesLoaded: true })
    sessions().set(source.id, source)
    sessions().set(target.id, target)
    const summary = deferred<string | null>()
    ;(sm as any).generateSessionHandoffSummary = () => summary.promise
    ;(sm as any).handoffSummaryWaitMs = 10
    target.pendingHandoffSummary = (sm as any).attachHandoffSummary(source, target)
    await (sm as any).waitForHandoffSummary(target)
    summary.resolve('late result')
    await target.pendingHandoffSummary
    expect(target.transferredSessionSummary).toBeUndefined()
  })

  it('discards a summary when the source or target privacy changes during generation', async () => {
    for (const changed of ['source', 'target'] as const) {
      const source = createManagedSession({ id: `source-${changed}` }, workspace() as never, { messagesLoaded: true })
      const target = createManagedSession({ id: `target-${changed}` }, workspace() as never, { messagesLoaded: true })
      sessions().set(source.id, source)
      sessions().set(target.id, target)
      const summary = deferred<string | null>()
      ;(sm as any).generateSessionHandoffSummary = () => summary.promise
      const pending = (sm as any).attachHandoffSummary(source, target)
      const id = changed === 'source' ? source.id : target.id
      ;(sm as any).recoveryPrivacyRevisions.set(id, 1)
      summary.resolve('stale result')
      await pending
      expect(target.transferredSessionSummary).toBeUndefined()
    }
  })

  it('refuses summary intake while an ancestor move is already changing the source family', async () => {
    const { managed: parent } = await sessionWithAgent('family-parent')
    const { managed: source } = await sessionWithAgent('family-source')
    source.parentSessionId = parent.id
    ;(sm as any).privateSessionsEnabled = () => true
    const barrier = deferred<void>()
    ;(sm as any).recoveryOwnershipWrites.set(parent.id, barrier.promise)
    const moving = sm.setSessionPrivate(parent.id, true)
    for (let i = 0; i < 100 && !(sm as any).recoveryPrivacyInFlight.has(source.id); i++) await new Promise(resolve => setTimeout(resolve, 1))
    expect((sm as any).recoveryPrivacyInFlight.has(source.id)).toBe(true)
    let created = false
    ;(sm as any).createSession = async () => { created = true; throw new Error('unexpected create') }
    await expect(sm.continueSessionInNewSession(source.id, true)).rejects.toThrow('Handoff summary unavailable')
    await expect(sm.exportRemoteSessionTransfer(source.id, source.workspace.id)).rejects.toThrow('Handoff summary unavailable')
    expect(created).toBe(false)
    barrier.resolve()
    await moving
    expect(source.isPrivate).toBe(true)
  })

  it('never attaches a Private source summary to a public target even for an authorized requester', async () => {
    const source = createManagedSession({ id: 'private-source', isPrivate: true }, workspace() as never, { messagesLoaded: true })
    const target = createManagedSession({ id: 'public-target' }, workspace() as never, { messagesLoaded: true })
    sessions().set(source.id, source)
    sessions().set(target.id, target)
    let dispatched = false
    ;(sm as any).generateSessionHandoffSummary = async () => { dispatched = true; return 'private content' }
    await (sm as any).attachHandoffSummary(source, target, undefined, () => {})
    expect(dispatched).toBe(false)
    expect(target.transferredSessionSummary).toBeUndefined()
  })

  it('discards a continuation when an ancestor move starts during target creation', async () => {
    const { managed: parent } = await sessionWithAgent('racing-parent')
    const { managed: source } = await sessionWithAgent('racing-source')
    source.parentSessionId = parent.id
    const target = createManagedSession({ id: 'racing-target' }, workspace() as never, { messagesLoaded: true })
    ;(sm as any).privateSessionsEnabled = () => true
    ;(sm as any).handoffPiBinding = () => undefined
    const creating = deferred<{ id: string }>()
    const moveBarrier = deferred<void>()
    ;(sm as any).createSession = () => creating.promise
    ;(sm as any).recoveryOwnershipWrites.set(parent.id, moveBarrier.promise)
    let dispatched = false
    ;(sm as any).generateSessionHandoffSummary = async () => { dispatched = true; return 'must not publish' }
    const continuation = sm.continueSessionInNewSession(source.id, true)
    const moving = sm.setSessionPrivate(parent.id, true)
    try {
      for (let i = 0; i < 100 && !(sm as any).recoveryPrivacyInFlight.has(source.id); i++) await new Promise(resolve => setTimeout(resolve, 1))
      expect((sm as any).recoveryPrivacyInFlight.has(source.id)).toBe(true)
      sessions().set(target.id, target)
      creating.resolve({ id: target.id })
      await continuation
      await target.pendingHandoffSummary
      expect(dispatched).toBe(false)
      expect(target.transferredSessionSummary).toBeUndefined()
    } finally {
      moveBarrier.resolve()
      creating.resolve({ id: target.id })
      await moving
    }
  })

  it('times out a Pi remote transfer but retains its source slot until verified drain', async () => {
    const { managed, turns } = await sessionWithAgent('pi-remote')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 1500
    const started = deferred<void>()
    const result = deferred<string | null>()
    const drain = deferred<void>()
    let cancelled = false
    ;(sm as any).createUtilityAgent = () => ({
      destroy() {},
      startIsolatedSummary(_prompt: string, options: { beforeSend: () => void }) {
        options.beforeSend()
        started.resolve()
        return { result: result.promise, drained: drain.promise, cancel: () => { cancelled = true; result.reject(new Error('cancelled')) } }
      },
    })
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id)
    await started.promise
    await expect(exporting).rejects.toThrow('Handoff summary timed out')
    expect(cancelled).toBe(true)
    let entered = false
    const slot = (sm as any).reserveAdmission(managed.id)
    const next = (sm as any).sendInSlot(slot, async () => { entered = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(entered).toBe(false)
    drain.resolve()
    await next
    expect(entered).toBe(true)
    await sm.sendMessage(managed.id, 'after drain')
    expect(turns).toEqual([{ message: 'after drain', summary: undefined }])
    await sm.flushAllSessions()
  })

  it('holds the source slot through a real synthetic Pi child close after timeout', async () => {
    const { managed } = await sessionWithAgent('pi-real-child')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 2000
    const log = join(tmpRoot, 'pi-commands')
    let agent!: InstanceType<typeof PiAgent>
    ;(sm as any).createUtilityAgent = () => {
      agent = new PiAgent({ provider: 'pi', providerType: 'pi_compat', authType: 'api_key_with_endpoint',
        isHeadless: true, workspace: managed.workspace,
        envOverrides: { FIXTURE_LOG: log, FIXTURE_MODE: 'stall' },
        runtime: { paths: { node: process.execPath, piServer: join(import.meta.dir, '../../../shared/src/agent/__tests__/fixtures/pi-isolated-child.cjs') },
          piAuthProvider: 'openai', customEndpoint: { api: 'openai-completions' }, customModels: ['test'] },
      } as never)
      ;(agent as any).getPiAuth = async () => undefined
      return agent
    }
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id)
    const lines = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    for (let i = 0; i < 200 && !lines().includes('mini_completion'); i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(lines()).toContain('mini_completion')
    const child = (agent as any).subprocess
    await expect(exporting).rejects.toThrow('Handoff summary timed out')
    let entered = false
    const next = (sm as any).sendInSlot((sm as any).reserveAdmission(managed.id), async () => { entered = true })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(entered).toBe(false)
    await next
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    expect(lines().filter(line => line === 'mini_completion')).toHaveLength(1)
    await sm.flushAllSessions()
  }, 10_000)

  it('completes a real synthetic Pi transfer on the same isolated route', async () => {
    const { managed } = await sessionWithAgent('pi-real-success')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 5000
    const log = join(tmpRoot, 'pi-success-commands')
    let agent!: InstanceType<typeof PiAgent>
    ;(sm as any).createUtilityAgent = () => {
      agent = new PiAgent({ provider: 'pi', providerType: 'pi_compat', authType: 'api_key_with_endpoint',
        isHeadless: true, workspace: managed.workspace, envOverrides: { FIXTURE_LOG: log, FIXTURE_MODE: 'success' },
        runtime: { paths: { node: process.execPath, piServer: join(import.meta.dir, '../../../shared/src/agent/__tests__/fixtures/pi-isolated-child.cjs') },
          piAuthProvider: 'openai', customEndpoint: { api: 'openai-completions' }, customModels: ['test'] },
      } as never)
      ;(agent as any).getPiAuth = async () => undefined
      return agent
    }
    let child: any
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id)
    for (let i = 0; i < 200 && !child; i++) {
      child = (agent as any)?.subprocess
      if (!child) await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(child).toBeDefined()
    expect((await exporting)?.summary).toBe('synthetic')
    expect(readFileSync(log, 'utf8').trim().split('\n').filter(line => line === 'mini_completion')).toHaveLength(1)
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    await sm.flushAllSessions()
  }, 10_000)

  it('returns a Pi remote summary only after the owned child drains', async () => {
    const { managed } = await sessionWithAgent('pi-success')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 5000
    const started = deferred<void>()
    const drain = deferred<void>()
    ;(sm as any).createUtilityAgent = () => ({
      destroy() {},
      startIsolatedSummary(_prompt: string, options: { beforeSend: () => void }) {
        options.beforeSend()
        started.resolve()
        return { result: Promise.resolve('synthetic summary'), drained: drain.promise, cancel() {} }
      },
    })
    let returned = false
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id).then(value => { returned = true; return value })
    await started.promise
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(returned).toBe(false)
    drain.resolve()
    expect((await exporting)?.summary).toBe('synthetic summary')
    await sm.flushAllSessions()
  })

  for (const change of ['model', 'credential'] as const) it(`refuses a Pi summary if its ${change} changes before drain completes`, async () => {
    const { managed } = await sessionWithAgent('pi-post-drain-change')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    let model = 'fixture'
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: model })
    ;(sm as any).handoffSummaryWaitMs = 5000
    const started = deferred<void>()
    const drain = deferred<void>()
    ;(sm as any).createUtilityAgent = () => ({ destroy() {}, startIsolatedSummary(_prompt: string, options: { beforeSend: () => void }) {
      options.beforeSend()
      started.resolve()
      return { result: Promise.resolve('stale summary'), drained: drain.promise, cancel() {} }
    } })
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id)
    await started.promise
    if (change === 'model') {
      model = 'changed-model'
    } else {
      const { CredentialManager } = await import('@craft-agent/shared/credentials')
      const manager = new CredentialManager() as any
      manager.initialized = true
      manager.writeBackend = { name: 'fixture', set: async () => {} }
      await manager.set({ type: 'llm_api_key', connectionSlug: 'synthetic-pi' }, { value: 'synthetic-key' })
    }
    drain.resolve()
    await expect(exporting).rejects.toThrow('Handoff summary authority expired')
  })

  it('refuses Pi dispatch while a credential write is unresolved', async () => {
    const { managed } = await sessionWithAgent('pi-credential-writing')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'busy-synthetic-pi' }, resolvedModel: 'fixture' })
    let started = false
    ;(sm as any).createUtilityAgent = () => { started = true; throw new Error('unexpected dispatch') }
    const { CredentialManager } = await import('@craft-agent/shared/credentials')
    const manager = new CredentialManager() as any
    manager.initialized = true
    const release = deferred<void>()
    manager.writeBackend = { name: 'fixture', set: () => release.promise }
    const writing = manager.set({ type: 'llm_api_key', connectionSlug: 'busy-synthetic-pi' }, { value: 'synthetic-key' })
    try {
      await Promise.resolve()
      await Promise.resolve()
      await expect(sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id)).rejects.toThrow('Handoff provider changed')
      expect(started).toBe(false)
    } finally {
      release.resolve()
      await writing
    }
  })

  it('refuses conflicting sends and family moves promptly while leaving another chat usable', async () => {
    const { managed: source } = await sessionWithAgent('held-source')
    const { managed: healthy, turns } = await sessionWithAgent('healthy-source')
    ;(sm as any).handoffPiBinding = () => ({ slug: 'synthetic-pi' })
    const release = (sm as any).beginPiHandoff(source)
    try {
      await expect(sm.sendMessage(source.id, 'blocked')).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
      await expect(sm.setSessionPrivate(source.id, true)).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
      await expect(sm.exportRemoteSessionTransfer(source.id, source.workspace.id)).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
      await expect(sm.continueSessionInNewSession(source.id, true)).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
      await expect(sm.createSession(source.workspace.id, { parentSessionId: source.id })).rejects.toMatchObject({ code: 'HANDOFF_DRAIN_PENDING' })
      expect(() => sm.beginPrivateDisable(source.workspace.id)).toThrow('handoff')
      await sm.sendMessage(healthy.id, 'healthy')
      expect(turns).toEqual([{ message: 'healthy', summary: undefined }])
    } finally {
      release()
    }
    const finishDisable = sm.beginPrivateDisable(source.workspace.id)
    expect(() => (sm as any).beginPiHandoff(source)).toThrow('handoff')
    finishDisable()
  })

  it('rechecks the requester at the Pi pre-send boundary', async () => {
    const { managed } = await sessionWithAgent('pi-revoked')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 5000
    const started = deferred<void>()
    const result = deferred<string | null>()
    const drain = deferred<void>()
    let beforeSend!: () => void
    let allowed = true
    ;(sm as any).createUtilityAgent = () => ({
      destroy() {},
      startIsolatedSummary(_prompt: string, options: { beforeSend: () => void }) {
        beforeSend = options.beforeSend
        started.resolve()
        return { result: result.promise, drained: drain.promise, cancel() {} }
      },
    })
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id, () => {
      if (!allowed) throw new Error('attachment expired')
    })
    await started.promise
    allowed = false
    expect(() => beforeSend()).toThrow('attachment expired')
    result.reject(new Error('attachment expired'))
    drain.resolve()
    await expect(exporting).rejects.toThrow('attachment expired')
    await sm.flushAllSessions()
  })

  it('refuses a card that becomes queued before the Pi prompt write', async () => {
    const { managed } = await sessionWithAgent('pi-card-requeued')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 5000
    const started = deferred<void>()
    const result = deferred<string | null>()
    const drain = deferred<void>()
    let beforeSend!: () => void
    ;(sm as any).createUtilityAgent = () => ({ destroy() {}, startIsolatedSummary(_prompt: string, options: { beforeSend: () => void }) {
      beforeSend = options.beforeSend
      started.resolve()
      return { result: result.promise, drained: drain.promise, cancel() {} }
    } })
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id)
    await started.promise
    managed.messages[0]!.isQueued = true
    expect(() => beforeSend()).toThrow('Handoff summary authority expired')
    result.reject(new Error('Handoff summary authority expired'))
    drain.resolve()
    await expect(exporting).rejects.toThrow('Handoff summary authority expired')
  })

  it('cancels a Pi transfer when the requester disconnects and retains the source slot', async () => {
    const { managed } = await sessionWithAgent('pi-disconnect')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 5000
    const started = deferred<void>()
    const result = deferred<string | null>()
    const drain = deferred<void>()
    let cancelled = false
    ;(sm as any).createUtilityAgent = () => ({
      destroy() {},
      startIsolatedSummary() {
        started.resolve()
        return { result: result.promise, drained: drain.promise, cancel: () => { cancelled = true; result.reject(new Error('cancelled')) } }
      },
    })
    const attachment = new AbortController()
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id, undefined, attachment.signal)
    await started.promise
    attachment.abort()
    await expect(exporting).rejects.toThrow('Handoff summary cancelled')
    expect(cancelled).toBe(true)
    let entered = false
    const next = (sm as any).sendInSlot((sm as any).reserveAdmission(managed.id), async () => { entered = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(entered).toBe(false)
    drain.resolve()
    await next
    await sm.flushAllSessions()
  })

  it('refuses a Pi provider change while the source slot is queued', async () => {
    const { managed } = await sessionWithAgent('pi-route-change')
    managed.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    let slug = 'synthetic-pi'
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 5000
    let created = false
    ;(sm as any).createUtilityAgent = () => { created = true; throw new Error('unexpected dispatch') }
    const blocker = (sm as any).reserveAdmission(managed.id)
    await blocker.ready
    const exporting = sm.exportRemoteSessionTransfer(managed.id, managed.workspace.id)
    slug = 'other-pi'
    blocker.release()
    await expect(exporting).rejects.toThrow('Handoff provider changed')
    expect(created).toBe(false)
    await sm.flushAllSessions()
  })

  for (const route of ['remote', 'coding'] as const) {
    it(`summarizes cold ${route} without replaying or including queued cards`, async () => {
      const source = createManagedSession({ id: `cold-${route}` }, workspace() as never, { messagesLoaded: false })
      sessions().set(source.id, source)
      await saveSession({ id: source.id, workspaceRootPath: tmpRoot, createdAt: 1, lastUsedAt: 1,
        messages: [
          { id: 'sent', type: 'user', content: 'sent-marker', timestamp: 1 },
          { id: 'queued', type: 'user', content: 'queued-secret-marker', timestamp: 2, isQueued: true },
        ], tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } } as any)
      ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
      ;(sm as any).handoffSummaryWaitMs = 5000
      let prompt = ''
      let replays = 0
      const delivered: string[] = []
      const replay = (sm as any).processNextQueuedMessage.bind(sm)
      ;(sm as any).processNextQueuedMessage = (id: string, release?: () => void) => { replays++; replay(id, release) }
      ;(sm as any).getOrCreateAgent = async () => ({
        getModel: () => 'fixture', setAllSources() {}, getSessionId: () => 'fixture',
        chat: async function* (message: string) { delivered.push(message); yield { type: 'complete' } },
      })
      ;(sm as any).createUtilityAgent = () => ({ destroy() {}, startIsolatedSummary(input: string, options: { beforeSend: () => void }) {
        options.beforeSend()
        prompt = input
        return { result: Promise.resolve('summary'), drained: Promise.resolve(), cancel() {} }
      } })
      if (route === 'remote') {
        expect((await sm.exportRemoteSessionTransfer(source.id, source.workspace.id))?.summary).toBe('summary')
      } else {
        const target = createManagedSession({ id: 'cold-target' }, workspace() as never, { messagesLoaded: true })
        sessions().set(target.id, target)
        ;(sm as any).createSession = async () => ({ id: target.id })
        await sm.continueSessionInNewSession(source.id, true)
        await target.pendingHandoffSummary
        expect(target.transferredSessionSummary).toBe('summary')
      }
      expect(prompt).toContain('sent-marker')
      expect(prompt).not.toContain('queued-secret-marker')
      expect(source.messagesLoaded).toBe(false)
      expect(replays).toBe(0)
      await sm.getSession(source.id)
      for (let i = 0; i < 200 && !delivered.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
      expect(replays).toBe(1)
      expect(delivered).toEqual(['queued-secret-marker'])
    })
  }

  it('cancels a late Pi coding handoff and retains the source slot until drain', async () => {
    const { managed: source } = await sessionWithAgent('pi-coding-source')
    source.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    const target = createManagedSession({ id: 'pi-coding-target' }, workspace() as never, { messagesLoaded: true })
    ;(sm as any).createSession = async () => { sessions().set(target.id, target); return { id: target.id } }
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 1500
    const started = deferred<void>()
    const result = deferred<string | null>()
    const drain = deferred<void>()
    let cancelled = false
    ;(sm as any).createUtilityAgent = () => ({
      destroy() {},
      startIsolatedSummary(_prompt: string, options: { beforeSend: () => void }) {
        options.beforeSend()
        started.resolve()
        return { result: result.promise, drained: drain.promise, cancel: () => { cancelled = true; result.reject(new Error('cancelled')) } }
      },
    })
    await sm.continueSessionInNewSession(source.id, true)
    await started.promise
    await (sm as any).waitForHandoffSummary(target)
    expect(cancelled).toBe(true)
    expect(target.transferredSessionSummary).toBeUndefined()
    let entered = false
    const next = (sm as any).sendInSlot((sm as any).reserveAdmission(source.id), async () => { entered = true })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(entered).toBe(false)
    drain.resolve()
    await next
    expect(target.transferredSessionSummary).toBeUndefined()
    await sm.flushAllSessions()
  })

  it('keeps a coding handoff source held until its real synthetic Pi child closes', async () => {
    const { managed: source } = await sessionWithAgent('pi-real-coding')
    source.messages = [{ id: 'm1', role: 'user', content: 'synthetic', timestamp: 1 }] as never
    const target = createManagedSession({ id: 'pi-real-target' }, workspace() as never, { messagesLoaded: true })
    ;(sm as any).createSession = async () => { sessions().set(target.id, target); return { id: target.id } }
    ;(sm as any).handoffBackendContext = () => ({ provider: 'pi', connection: { slug: 'synthetic-pi' }, resolvedModel: 'fixture' })
    ;(sm as any).handoffSummaryWaitMs = 2000
    const log = join(tmpRoot, 'pi-coding-commands')
    let agent!: InstanceType<typeof PiAgent>
    ;(sm as any).createUtilityAgent = () => {
      agent = new PiAgent({ provider: 'pi', providerType: 'pi_compat', authType: 'api_key_with_endpoint',
        isHeadless: true, workspace: source.workspace, envOverrides: { FIXTURE_LOG: log, FIXTURE_MODE: 'stall' },
        runtime: { paths: { node: process.execPath, piServer: join(import.meta.dir, '../../../shared/src/agent/__tests__/fixtures/pi-isolated-child.cjs') },
          piAuthProvider: 'openai', customEndpoint: { api: 'openai-completions' }, customModels: ['test'] },
      } as never)
      ;(agent as any).getPiAuth = async () => undefined
      return agent
    }
    await sm.continueSessionInNewSession(source.id, true)
    const lines = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
    for (let i = 0; i < 200 && !lines().includes('mini_completion'); i++) await new Promise(resolve => setTimeout(resolve, 5))
    expect(lines()).toContain('mini_completion')
    const child = (agent as any).subprocess
    await (sm as any).waitForHandoffSummary(target)
    let entered = false
    const next = (sm as any).sendInSlot((sm as any).reserveAdmission(source.id), async () => { entered = true })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(entered).toBe(false)
    await next
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    expect(lines().filter(line => line === 'mini_completion')).toHaveLength(1)
    expect(target.transferredSessionSummary).toBeUndefined()
  }, 10_000)
})

// The summary agent is a one-shot ClaudeAgent: without postInit its CLI started from process.env,
// which holds another session's credentials (another account, or a gateway), or none at all.
describe('handoff summary agent', () => {
  let tmpRoot: string
  let sm: InstanceType<typeof SessionManager>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-handoff-agent-'))
    sm = new SessionManager()
    sm.setEventSink(() => {})
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it("summarizes only with the session connection's credentials", async () => {
    const workspace = { id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession({ id: 'source', name: 'source' }, workspace as never, { messagesLoaded: true })
    managed.messages = [
      { id: 'm1', role: 'user', content: 'Fix the login bug', timestamp: 1 },
      { id: 'm2', role: 'assistant', content: 'Fixed it in auth.ts', timestamp: 2 },
    ] as never
    const calls: string[] = []
    let authInjected = false
    // The one-shot agent handoff summaries share with Crafty's Rewrite/Translate
    ;(sm as any).createUtilityAgent = () => ({
      postInit: async () => {
        calls.push('postInit')
        return { authInjected, authWarning: 'Failed to get OAuth token for: claude-max' }
      },
      runMiniCompletion: async () => {
        calls.push('runMiniCompletion')
        return 'The user asked to fix the login bug; it is fixed in auth.ts.'
      },
      destroy: () => { calls.push('destroy') },
    })

    expect(await (sm as any).generateSessionHandoffSummary(managed)).toBeNull()
    expect(calls).toEqual(['postInit', 'destroy'])

    calls.length = 0
    authInjected = true
    expect(await (sm as any).generateSessionHandoffSummary(managed)).toBe('The user asked to fix the login bug; it is fixed in auth.ts.')
    expect(calls).toEqual(['postInit', 'runMiniCompletion', 'destroy'])
  })
})
