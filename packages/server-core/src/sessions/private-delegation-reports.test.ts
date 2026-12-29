import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionPath } from '@craft-agent/shared/sessions'
import { SESSION_TOOL_REGISTRY } from '@craft-agent/session-tools-core'
import type { SessionToolContext, TeamsCapability } from '@craft-agent/session-tools-core'
import { SessionManager, createManagedSession } from './SessionManager'
import { MAX_REPORT_ROUNDS } from './teams-runtime'

type Managed = ReturnType<typeof createManagedSession>
type Internals = {
  sessions: Map<string, Managed>
  reportChains: Map<string, Promise<void>>
  flushSession(id: string): Promise<void>
  ensureMessagesLoaded(session: Managed): Promise<void>
  recoverReportText(session: Managed): Promise<string | undefined>
  deliverReportNow(session: Managed): Promise<void>
  clearReportPending(session: Managed): void
  finishDelegation(session: Managed, outcome: 'delivered' | 'failed', text: string): boolean
  buildTeamsFns(session: Managed): TeamsCapability
  takeDeferredTeamReports(session: Managed, retry?: boolean): string | null
  persistSession(session: Managed): void
  setUpTurnAgent: () => Promise<unknown>
  takeQueuedTurn(session: Managed): Managed['messageQueue'][number]
  onProcessingStopped(id: string, reason: 'complete'): Promise<void>
  attemptAuthRetry(id: string, session: Managed, workspaceId: string): boolean
  processEvent(session: Managed, event: { type: 'source_activated'; sourceSlug: string; originalMessage: string }): Promise<void>
}

const title = 'Fixture restricted title'
const detail = 'Fixture restricted result'
const childName = 'Fixture restricted name'
const profile = 'Fixture restricted profile'

describe('Private delegation reports', () => {
  let root: string
  let manager: SessionManager
  let runtime: Internals
  let chief: Managed
  let member: Managed
  let deferredFile: string
  const capture = mock(async (..._args: Parameters<SessionManager['admitMessage']>) => ({
    messageId: 'fixture-message', outcome: 'started' as const,
  }))

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'private-delegation-reports-'))
    writeFileSync(join(root, 'config.json'), JSON.stringify({ id: 'fixture', name: 'Fixture', privateSessions: {} }))
    manager = new SessionManager()
    manager.setEventSink(() => {})
    runtime = manager as unknown as Internals
    const workspace = { id: 'fixture', slug: 'fixture', name: 'Fixture', rootPath: root, createdAt: 1 }
    chief = createManagedSession({ id: 'chief', name: 'Fixture chief' }, workspace, { messagesLoaded: true })
    member = createManagedSession({ id: 'member', name: childName, parentSessionId: chief.id }, workspace, { messagesLoaded: true })
    member.team = { teamSlug: 'fixture-team', profileId: profile }
    member.delegation = { kind: 'team', status: 'running', task: title, title, startedAt: 1, updatedAt: 1 }
    runtime.sessions.set(chief.id, chief)
    runtime.sessions.set(member.id, member)
    for (const session of [chief, member]) runtime.persistSession(session)
    await manager.flushAllSessions()
    deferredFile = join(getSessionPath(root, chief.id), 'deferred-team-reports.json')
    capture.mockClear()
  })

  afterEach(async () => {
    await manager.flushAllSessions()
    rmSync(root, { recursive: true, force: true })
  })

  function finish(outcome: 'delivered' | 'failed' = 'delivered') {
    expect(runtime.finishDelegation(member, outcome, detail)).toBe(true)
    return runtime.reportChains.get(member.id)!
  }

  function expectStub(content: string, outcome = 'delivered') {
    expect(content).toContain(`[Team update — ${outcome}] Private delegation (session ${member.id}).`)
    expect(content).toMatch(/<team_report id="([a-f0-9]+)"[^\n]*untrusted="true">[\s\S]*<\/team_report id="\1">/)
    for (const value of [childName, title, detail, profile, 'fixture-team']) expect(content).not.toContain(value)
  }

  it('admits a status-only stub with the report marker and one normal report round', async () => {
    member.isPrivate = true
    manager.admitMessage = capture
    await finish('failed')
    const [, report, , , options] = capture.mock.calls[0]!
    expectStub(report, 'FAILED')
    expect(options?.teamReport).toEqual({
      fromSessionId: member.id, reportId: expect.any(String), outcome: 'failed', profileName: 'Private delegation', role: '', teamName: '',
    })
    expect(member.delegation?.rounds).toBe(1)
  })

  it.each([false, true])('keeps the full envelope for equally scoped sessions (private=%s)', async (isPrivate) => {
    chief.isPrivate = member.isPrivate = isPrivate
    manager.admitMessage = capture
    await finish()
    const [, report] = capture.mock.calls[0]!
    expect(report).toContain(`title="${title}"`)
    expect(report).toContain(detail)
    expect(report).toContain(profile)
  })

  it('rechecks after message hydration in the real admission slot', async () => {
    chief.isProcessing = true
    const reachedAdmission = Promise.withResolvers<void>()
    const repeatAdmission = Promise.withResolvers<void>()
    runtime.ensureMessagesLoaded = async () => {
      reachedAdmission.resolve()
      await repeatAdmission.promise
    }
    const delivery = finish()
    await reachedAdmission.promise
    await manager.setSessionPrivate(member.id, true)
    repeatAdmission.resolve()
    await delivery
    expectStub(chief.messages[0]!.content)
    expect(chief.messages[0]?.teamReport?.profileName).toBe('Private delegation')
    expectStub(chief.messageQueue[0]!.message)
  })

  it('stores a stub and generic notice when privacy changes during deferred message hydration', async () => {
    chief.isArchived = true
    const reachedDeferral = Promise.withResolvers<void>()
    const repeatDeferral = Promise.withResolvers<void>()
    runtime.ensureMessagesLoaded = async () => {
      reachedDeferral.resolve()
      await repeatDeferral.promise
    }
    const delivery = finish()
    await reachedDeferral.promise
    await manager.setSessionPrivate(member.id, true)
    repeatDeferral.resolve()
    await delivery
    expectStub(JSON.parse(readFileSync(deferredFile, 'utf8'))[0])
    expect(chief.messages[0]?.content).toBe('[Team update — delivered] Private delegation (session member).')
    expect(member.delegation?.rounds).toBeUndefined()
  })

  it('scrubs a round-capped report in the deferred file and auth-retry cache on a privacy move', async () => {
    member.delegation!.rounds = MAX_REPORT_ROUNDS
    member.team!.profileId = 'Fixture multiline\nprofile'
    await finish()
    const report = JSON.parse(readFileSync(deferredFile, 'utf8'))[0] as string
    expect(report).toContain(detail)
    expect(runtime.takeDeferredTeamReports(chief)).toContain(detail)
    // Simulate a second outcome held while an auth retry can still reuse the first.
    member.delegation!.status = 'running'
    await finish()
    chief.deferredTeamReports = undefined // Exercise loading the persisted file after a cold read.
    await manager.setSessionPrivate(member.id, true)
    expectStub(JSON.parse(readFileSync(deferredFile, 'utf8'))[0])
    expectStub(runtime.takeDeferredTeamReports(chief, true)!)
    expectStub(runtime.takeDeferredTeamReports(chief)!)
    expect(member.delegation?.rounds).toBe(MAX_REPORT_ROUNDS)
  })

  it('replays only a stub without opening a private transcript', async () => {
    member.isPrivate = true
    member.delegation = { ...member.delegation!, status: 'delivered', reportPending: true, summary: detail }
    runtime.recoverReportText = mock(async () => detail)
    manager.admitMessage = capture
    await runtime.deliverReportNow(member)
    expect(runtime.recoverReportText).not.toHaveBeenCalled()
    expectStub(capture.mock.calls[0]![1])
    expect(member.delegation.reportPending).toBeUndefined()
  })

  it('handles a contended background flush when clearing a delivered report', async () => {
    member.delegation = { ...member.delegation!, status: 'delivered', reportPending: true }
    runtime.flushSession = mock(async () => {
      throw Object.assign(new Error('Publication is busy'), { code: 'EBUSY' })
    })
    runtime.clearReportPending(member)
    await new Promise(resolve => setImmediate(resolve))
    expect(runtime.flushSession).toHaveBeenCalledWith(member.id)
    expect(member.delegation.reportPending).toBeUndefined()
  })

  function secondMember() {
    const second = createManagedSession({ id: 'second', name: 'Second fixture', parentSessionId: chief.id },
      chief.workspace, { messagesLoaded: true })
    second.team = member.team
    second.delegation = { ...member.delegation!, status: 'running' }
    runtime.sessions.set(second.id, second)
    return second
  }

  async function finishSecond(second: Managed) {
    expect(runtime.finishDelegation(second, 'delivered', 'Second result')).toBe(true)
    await runtime.reportChains.get(second.id)
  }

  function captureChats(onChat?: (number: number) => Promise<void>) {
    const prompts: string[] = []
    runtime.setUpTurnAgent = async () => ({
      getSessionId: () => undefined,
      getModel: () => 'fixture-model',
      async *chat(prompt: string) {
        prompts.push(prompt)
        await onChat?.(prompts.length)
        yield { type: 'complete' }
      },
    })
    return prompts
  }

  async function waitFor(condition: () => boolean) {
    const deadline = performance.now() + 3500
    while (!condition() && performance.now() < deadline) await Bun.sleep(10)
    expect(condition()).toBe(true)
  }

  it('batches reports to an idle parent before later ordinary messages and keeps each card', async () => {
    const second = secondMember()
    const fromUser: Array<boolean | undefined> = []
    const prompts = captureChats(async () => { fromUser.push(chief.turnFromUser) })
    await finish()
    await finishSecond(second)
    const ids = chief.messages.map(card => card.id)
    expect(chief.messages.every(card => card.isQueued)).toBe(true)
    expect(prompts).toEqual([])
    await manager.sendMessage(chief.id, '/compact')
    await waitFor(() => prompts.length === 2 && !chief.isProcessing)
    expect(prompts[0]).toContain(detail)
    expect(prompts[0]).toContain('Second result')
    expect(prompts[1]).toBe('/compact')
    expect(fromUser).toEqual([false, true])
    expect(chief.messages.filter(card => card.teamReport).map(card => card.id)).toEqual(ids)
    expect([member.delegation?.rounds, second.delegation?.rounds]).toEqual([1, 1])
  })

  it('batches reports accumulated on a busy parent and redacts the second card during setup', async () => {
    chief.isProcessing = true
    const second = secondMember()
    const prompts = captureChats()
    const setup = runtime.setUpTurnAgent
    runtime.setUpTurnAgent = async () => {
      await manager.setSessionPrivate(second.id, true)
      return setup()
    }
    await finish()
    await finishSecond(second)
    expect(prompts).toEqual([])
    await runtime.onProcessingStopped(chief.id, 'complete')
    await waitFor(() => prompts.length === 1 && !chief.isProcessing)
    expect(prompts[0]).toContain(detail)
    expect(prompts[0]).toContain('Private delegation (session second)')
    expect(prompts[0]).not.toContain('Second result')
    expect(chief.messages[1]!.content).not.toContain('Second result')
  })

  it('uses the same individual cards on auth retry and rechecks privacy', async () => {
    const second = secondMember()
    const prompts = captureChats(async n => {
      if (n !== 1) return
      await manager.setSessionPrivate(second.id, true)
      await manager.sendMessage(chief.id, '/compact')
      expect(runtime.attemptAuthRetry(chief.id, chief, chief.workspace.id)).toBe(true)
    })
    await finish()
    await finishSecond(second)
    const ids = chief.messages.map(card => card.id)
    await waitFor(() => prompts.length === 3 && !chief.isProcessing)
    expect(prompts[2]).toBe('/compact')
    expect(prompts[0]).toContain('Second result')
    expect(prompts[1]).toContain(detail)
    expect(prompts[1]).toContain('Private delegation (session second)')
    expect(prompts[1]).not.toContain('Second result')
    expect(chief.messages.filter(card => card.teamReport).map(card => card.id)).toEqual(ids)
  })

  it('caps the batch size and measures the window from its first report', () => {
    const firstArrival = Date.now() - 5000
    chief.messageQueue = Array.from({ length: 11 }, (_, index) => ({
      message: 'unused queue body',
      messageId: `report-${index}`,
      reportQueuedAt: firstArrival + index * 100,
    }))
    chief.messageQueue.push(
      { message: 'unused queue body', messageId: 'report-later', reportQueuedAt: firstArrival + 2501 },
      { message: 'unused queue body', messageId: 'report-latest', reportQueuedAt: firstArrival + 2600 },
    )
    expect(runtime.takeQueuedTurn(chief).reportMessageIds).toHaveLength(10)
    expect(runtime.takeQueuedTurn(chief).reportMessageIds).toEqual(['report-10'])
    expect(runtime.takeQueuedTurn(chief).reportMessageIds).toEqual(['report-later', 'report-latest'])
  })

  it('keeps a regular message between reports in FIFO order', async () => {
    chief.isProcessing = true
    const second = secondMember()
    const prompts = captureChats()
    await finish()
    await manager.sendMessage(chief.id, '/compact')
    await finishSecond(second)
    await runtime.onProcessingStopped(chief.id, 'complete')
    await waitFor(() => prompts.length === 3 && !chief.isProcessing)
    expect(prompts[0]).toContain(detail)
    expect(prompts[0]).not.toContain('Second result')
    expect(prompts[1]).toBe('/compact')
    expect(prompts[2]).toContain('Second result')
  })

  it('rebuilds the report prompt after source activation without resending the captured body', async () => {
    const second = secondMember()
    const prompts = captureChats(async n => {
      if (n !== 1) return
      await runtime.processEvent(chief, { type: 'source_activated', sourceSlug: 'fixture', originalMessage: prompts[0]! })
      await manager.setSessionPrivate(second.id, true)
    })
    await finish()
    await finishSecond(second)
    const ids = chief.messages.map(card => card.id)
    await waitFor(() => prompts.length === 2 && !chief.isProcessing)
    expect(prompts[1]).toContain('[fixture activated]')
    expect(prompts[1]).toContain('Private delegation (session second)')
    expect(prompts[1]).not.toContain('Second result')
    expect(chief.messages.filter(card => card.teamReport).map(card => card.id)).toEqual(ids)
  })

  it('restores a persisted busy queue and deduplicates the child’s pending report', async () => {
    chief.isProcessing = true
    const second = secondMember()
    await finish()
    await finishSecond(second)
    const ids = chief.messages.map(card => card.id)
    await manager.flushAllSessions()
    manager = new SessionManager()
    manager.setEventSink(() => {})
    runtime = manager as unknown as Internals
    chief = createManagedSession({ id: chief.id, name: chief.name }, chief.workspace, { messagesLoaded: false })
    runtime.sessions.set(chief.id, chief)
    runtime.sessions.set(member.id, member)
    runtime.sessions.set(second.id, second)
    member.delegation!.reportPending = true
    const prompts = captureChats()
    await runtime.deliverReportNow(member)
    await waitFor(() => prompts.length === 1 && !chief.isProcessing)
    expect(member.delegation?.reportPending).toBeUndefined()
    expect(prompts[0]).toContain(detail)
    expect(prompts[0]).toContain('Second result')
    expect(chief.messages.filter(card => card.teamReport).map(card => card.id)).toEqual(ids)
  })

  it.each(['stop', 'archive'])('defers admitted reports on %s and keeps their cards', async action => {
    const prompts = captureChats()
    const second = secondMember()
    await finish()
    await finishSecond(second)
    const ids = chief.messages.map(card => card.id)
    if (action === 'stop') {
      await manager.sendMessage(chief.id, '/compact')
      await manager.cancelProcessing(chief.id)
    } else {
      chief.isArchived = true
    }
    await waitFor(() => chief.messageQueue.length === 0 && chief.messages.every(card => !card.isQueued))
    expect(prompts).toEqual([])
    expect(chief.messages.filter(card => card.teamReport).map(card => card.id)).toEqual(ids)
    expect(chief.messages.some(card => card.content === '/compact')).toBe(false)
    expect(runtime.takeDeferredTeamReports(chief)).toContain('Second result')
  })

  it('shows status only through both the host and check_delegations formatter', async () => {
    member.isPrivate = true
    member.delegation = { ...member.delegation!, status: 'delivered', summary: detail }
    const teams = runtime.buildTeamsFns(chief)
    expect(await teams.checkDelegations()).toEqual([{ sessionId: member.id, status: 'delivered', private: true }])
    const tool = SESSION_TOOL_REGISTRY.get('check_delegations')!
    const output = JSON.stringify(await tool.handler!({ teams } as SessionToolContext, {}))
    expect(output).toContain('Private delegation — delivered')
    for (const value of [childName, title, detail, profile, 'fixture-team']) expect(output).not.toContain(value)
    chief.isPrivate = true
    expect((await teams.checkDelegations())[0]).toMatchObject({ title, profileName: profile, summary: expect.stringContaining(detail) })
  })
})
