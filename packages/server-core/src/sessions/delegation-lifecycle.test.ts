import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setPermissionMode } from '@craft-agent/shared/agent'
import { getSessionPath as getSessionStoragePath, pickSessionFields } from '@craft-agent/shared/sessions'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import { SessionManager, createManagedSession, type SessionCompletionEvent } from './SessionManager.ts'
import { DelegationRecoveryStore } from './delegation-recovery-store.bun.ts'
import { DelegationRecoveryCoordinator, emptyCompositeRecoveryState, parseCompositeRecoveryState } from './delegation-recovery-coordinator.ts'

/**
 * #23: the delegation lifecycle stays consistent with what actually runs. The watchdog leaves work
 * waiting on background agents alone, an outcome is reported once, stops/failures/deletes/archives
 * cascade to delegated descendants, reports never wake a stopped or archived parent, a handover
 * reports once (from the new team), and a report a crash interrupted is re-sent exactly once.
 */

const TEAMS: AgentTeam[] = [
  {
    slug: 'field-research', name: 'Field Research', description: 'Ecological field surveys', lead: 'pi', charter: '', path: '/ws/teams/field-research',
    profiles: [
      { id: 'pi', name: 'Principal Investigator', role: 'Study design', sources: [], skills: [], instructions: '', path: '/p/pi.md' },
      { id: 'ecologist', name: 'Field Ecologist', role: 'Surveys', sources: [], skills: [], instructions: '', path: '/p/eco.md' },
    ],
  },
  {
    slug: 'lab', name: 'Lab Analysis', description: 'Sample analysis', lead: 'chemist', charter: '', path: '/ws/teams/lab',
    profiles: [
      { id: 'chemist', name: 'Lab Chemist', role: 'Analysis', sources: [], skills: [], instructions: '', path: '/p/chem.md' },
    ],
  },
]

type Managed = ReturnType<typeof createManagedSession>

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 5))
  if (!condition()) throw new Error(`timed out waiting for ${what}`)
}

/** Lets pending report deliveries (async flush → admit) run. */
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

describe('delegation lifecycle (#23)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let admitted: Array<{ sessionId: string; message: string }>
  let cancelled: Array<{ sessionId: string; origin: string | undefined }>
  let admitImpl: ((sessionId: string, message: string) => Promise<unknown>) | null
  let seq = 0

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-delegation-lifecycle-'))
    sm = new SessionManager()
    admitted = []
    cancelled = []
    admitImpl = null
    const s = sm as any
    s.loadTeamsSafe = () => TEAMS
    s.persistSession = () => {}
    s.flushSession = async () => {}
    s.existingSourceSlugs = () => []
    s.decisionFeatureActive = () => false
    s.applyTurnOutcome = async () => {}
    s.refreshTitleIfDrifted = async () => {}
    s.admitMessage = async (sessionId: string, message: string) => {
      admitted.push({ sessionId, message })
      if (admitImpl) return admitImpl(sessionId, message)
      return { messageId: `m-${admitted.length}`, outcome: 'started' }
    }
    const realCancel = s.cancelProcessing.bind(sm)
    s.cancelProcessing = async (sessionId: string, silent?: boolean, origin?: 'user' | 'cascade') => {
      cancelled.push({ sessionId, origin })
      // A cascade stop's turn end is driven by the test (onDelegatedTurnEnded), not a real backend
      if (origin === 'cascade') return
      return realCancel(sessionId, silent, origin)
    }
    s.createSession = async (_workspaceId: string, options: { parentSessionId?: string }) => {
      const id = `child-${++seq}`
      s.sessions.set(id, createManagedSession({ id, name: id, parentSessionId: options.parentSessionId }, workspace() as never, { messagesLoaded: true }))
      return { id }
    }
    sm.setEventSink(() => {})
  })

  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  const workspace = () => ({ id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() })

  function session(id: string, opts: { parent?: Managed; team?: [string, string]; delegation?: Partial<SessionDelegation>; processing?: boolean } = {}): Managed {
    const managed = createManagedSession({ id, name: id }, workspace() as never, { messagesLoaded: true })
    if (opts.parent) managed.parentSessionId = opts.parent.id
    if (opts.team) managed.team = { teamSlug: opts.team[0], profileId: opts.team[1] }
    if (opts.delegation || opts.parent) {
      managed.delegation = { kind: 'member', title: `${id} work`, task: 't', status: 'running', startedAt: 1, updatedAt: Date.now(), ...opts.delegation }
    }
    if (opts.processing) managed.isProcessing = true
    ;(sm as any).sessions.set(id, managed)
    setPermissionMode(id, 'allow-all')
    return managed
  }

  /** A chief with a lead (running, field-research/pi) and two members under the lead. */
  function tree() {
    const chief = session('chief')
    const lead = session('lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team' } })
    const m1 = session('m1', { parent: lead, team: ['field-research', 'ecologist'], processing: true })
    const m2 = session('m2', { parent: lead, team: ['field-research', 'ecologist'] })
    return { chief, lead, m1, m2 }
  }

  const turnEnded = (evt: Partial<SessionCompletionEvent> & { sessionId: string }) =>
    (sm as any).onDelegatedTurnEnded({ workspaceId: 'ws-test', reason: 'complete', fromUser: true, ...evt })
  const reportsTo = (id: string) => admitted.filter(a => a.sessionId === id)
  const deferredFile = (m: Managed) => join(getSessionStoragePath(tmpRoot, m.id), 'deferred-team-reports.json')

  it.skipIf(process.platform !== 'linux')('holds successive protected runs in order without waking the parent', async () => {
    const parent = session('parent')
    const child = session('child', { parent, delegation: { kind: 'member' } })
    mkdirSync(getSessionStoragePath(tmpRoot, parent.id), { recursive: true })
    mkdirSync(getSessionStoragePath(tmpRoot, child.id), { recursive: true })
    mkdirSync(join(tmpRoot, 'profile'), { mode: 0o700 })
    const open = () => new DelegationRecoveryStore(join(tmpRoot, 'profile'), emptyCompositeRecoveryState(), parseCompositeRecoveryState)
    const store = open()
    const coordinator = new DelegationRecoveryCoordinator(store)
    const scope = { workspace: tmpRoot, parent: parent.id, child: child.id, lifetime: 'lifetime' }
    const registrations = new Map([[tmpRoot, { id: workspace().id, epoch: 'test-registration' }]])
    ;(sm as any).readProtectedRegistrations = () => registrations
    ;(sm as any).protectedBootRegistrations = registrations
    coordinator.register(scope, 'member', 'test-registration')
    coordinator.beginRun(scope, 0, 'reserved-run')
    ;(sm as any).protectedDelegationRecovery = coordinator
    expect((sm as any).finishDelegation(child, 'delivered', 'result')).toBe(true)
    const reopened = open()
    expect(new DelegationRecoveryCoordinator(reopened).get(scope).outcomes[0]?.body).toContain('result')
    expect(child.delegation?.reportPending).toBe(true)
    child.delegation!.status = 'running'
    expect(() => (sm as any).finishDelegation(child, 'delivered', 'different result')).toThrow('Completion mismatch')
    expect(new DelegationRecoveryCoordinator(reopened).get(scope).outcomes).toHaveLength(1)
    ;(sm as any).markDelegationTurnStarted(child)
    const completion = { sessionId: child.id, workspaceId: child.workspace.id, reason: 'complete', finalText: 'second result' }
    ;(sm as any).protectedCompletionRuns.set(completion, 'reserved-run')
    ;(sm as any).onDelegatedTurnEnded(completion)
    expect(coordinator.get(scope).outcomes).toHaveLength(1)
    const boundCompletion = { ...completion }
    ;(sm as any).protectedCompletionRuns.set(boundCompletion, (sm as any).protectedTurnRuns.get(child))
    ;(sm as any).onDelegatedTurnEnded(boundCompletion)
    expect(coordinator.get(scope).outcomes).toHaveLength(2)
    const acknowledge = coordinator.acknowledgeHeld.bind(coordinator)
    let newerWasPending = false
    coordinator.acknowledgeHeld = (scope, id, sequence, generation) => {
      if (sequence === 2) newerWasPending = child.delegation?.reportPending === true
      acknowledge(scope, id, sequence, generation)
    }
    await (sm as any).resendPendingReports()
    await (sm as any).resendPendingReports()
    expect(newerWasPending).toBe(true)
    expect(child.delegation?.reportPending).toBeUndefined()
    expect(new DelegationRecoveryCoordinator(reopened).get(scope).outcomes.map(outcome => [outcome.sequence, outcome.decision, outcome.acknowledged]))
      .toEqual([[1, 'held', true], [2, 'held', true]])
    // A reloaded projection can lag the protected ACK when persistence failed.
    child.delegation!.status = 'running'
    await (sm as any).resendPendingReports()
    expect(String(child.delegation?.status)).toBe('delivered')
    const reports: string[] = (sm as any).protectedHeldReports(parent)
    expect(reports).toHaveLength(2)
    expect(reports[0]).toContain('result')
    expect(reports[0]).not.toContain('second result')
    expect(reports[1]).toContain('second result')
    child.isPrivate = true
    expect((sm as any).protectedHeldReports(parent).join('\n')).not.toContain('result')
    expect(existsSync(deferredFile(parent))).toBe(false)
    reopened.close()
    store.close()
    expect(child.delegation?.reportId).toBeUndefined()
    expect(admitted).toHaveLength(0)
  })

  describe('watchdog and background work', () => {
    it('ends the turn as a failure if the wait snapshot cannot be written', async () => {
      const { chief, lead } = tree()
      lead.isProcessing = true
      lead.messages.push({ id: 'final', role: 'assistant', content: 'INTERIM', timestamp: 1 } as never)
      ;(sm as any).writeChildReportWait = () => { throw new Error('synthetic disk failure') }
      sm.onSessionComplete(evt => (sm as any).onDelegatedTurnEnded(evt))
      await (sm as any).onProcessingStopped(lead.id, 'complete')
      await settle()
      expect(lead.isProcessing).toBe(false)
      expect(lead.delegation!.status).toBe('failed')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('[Team update — FAILED]')
    })

    it('a turn that ends with background work running stays running and is marked as waiting', async () => {
      const chief = session('chief')
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'], delegation: { updatedAt: 1 } })
      turnEnded({ sessionId: member.id, finalText: 'started a background survey', backgroundWorkRunning: 1 })
      await settle()

      expect(member.delegation!.status).toBe('running')
      expect(member.delegation!.backgroundWorkPending).toBe(true)
      expect(member.delegation!.updatedAt).toBeGreaterThan(1)
      expect(reportsTo(chief.id)).toHaveLength(0)
    })

    it('is never failed while its background agent runs, and gets a full grace period after it ends', async () => {
      ;(sm as any).keepBackgroundTasksAlive = true
      const chief = session('chief')
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'] })
      member.delegation = { ...member.delegation!, backgroundWorkPending: true, updatedAt: Date.now() - 10 * 60_000 }
      member.backgroundTaskRegistry.set('bg-1', { taskId: 'bg-1', status: 'running', kind: 'agent', startedAt: 1 } as never)

      ;(sm as any).checkStalledDelegations()
      await settle()
      expect(member.delegation!.status).toBe('running')
      expect(Date.now() - member.delegation!.updatedAt).toBeLessThan(5_000)
      expect(reportsTo(chief.id)).toHaveLength(0)

      // The background agent ended, its wake-up turn hasn't started yet: still not failed
      member.backgroundTaskRegistry.get('bg-1')!.status = 'completed'
      member.delegation = { ...member.delegation!, updatedAt: Date.now() - 10 * 60_000 }
      ;(sm as any).checkStalledDelegations()
      await settle()
      expect(member.delegation!.status).toBe('running')
      expect(member.delegation!.backgroundWorkPending).toBeUndefined()
      expect(reportsTo(chief.id)).toHaveLength(0)

      // Truly idle past the grace period after that: failed, once
      member.delegation = { ...member.delegation!, updatedAt: Date.now() - 10 * 60_000 }
      ;(sm as any).checkStalledDelegations()
      ;(sm as any).checkStalledDelegations()
      await settle()
      expect(member.delegation!.status).toBe('failed')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('[Team update — FAILED]')
    })
  })

  describe('one report per outcome', () => {
    it('finishDelegation is a no-op once the delegation is no longer running', async () => {
      const chief = session('chief')
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'] })
      expect((sm as any).finishDelegation(member, 'delivered', 'the survey is done')).toBe(true)
      expect((sm as any).finishDelegation(member, 'failed', 'it could not start: late error')).toBe(false)
      turnEnded({ sessionId: member.id, reason: 'error' })
      await settle()

      expect(member.delegation!.status).toBe('delivered')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('[Team update — delivered]')
    })

    it('an error after the start was admitted does not fail a delegation that already delivered', async () => {
      const chief = session('chief')
      chief.team = undefined
      const s = sm as any
      // The child's start: admitted, its turn delivers, then the send rejects (as sendMessage can after admission)
      let rejectLate!: (e: Error) => void
      s.sendMessage = (_id: string, _msg: string, _a: unknown, _b: unknown, _o: unknown, _e: unknown, _r: unknown, onAck?: (id: string, o: string) => void) => {
        onAck?.('m-start', 'started')
        return new Promise<void>((_resolve, reject) => { rejectLate = reject })
      }
      // Real admitMessage for the child's start, the spy for reports to the chief
      const realAdmit = SessionManager.prototype.admitMessage
      admitImpl = null
      s.admitMessage = async (sessionId: string, message: string, ...rest: unknown[]) => {
        if (sessionId === chief.id) {
          admitted.push({ sessionId, message })
          return { messageId: 'r', outcome: 'started' }
        }
        return realAdmit.call(sm, sessionId, message, ...(rest as []))
      }
      const started = await s.buildTeamsFns(chief).assignTeam({ team: 'field-research', task: 'survey the wetland' })
      const child = s.sessions.get(started.sessionId) as Managed
      turnEnded({ sessionId: child.id, finalText: 'wetland surveyed' })
      rejectLate(new Error('stream closed after the turn'))
      await settle()

      expect(child.delegation!.status).toBe('delivered')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('delivered')
    })

    it('a start that is never admitted fails the delegation, once', async () => {
      const chief = session('chief')
      const s = sm as any
      s.sendMessage = async () => { throw new Error('connection not configured') }
      const realAdmit = SessionManager.prototype.admitMessage
      s.admitMessage = async (sessionId: string, message: string, ...rest: unknown[]) => {
        if (sessionId === chief.id) {
          admitted.push({ sessionId, message })
          return { messageId: 'r', outcome: 'started' }
        }
        return realAdmit.call(sm, sessionId, message, ...(rest as []))
      }
      const started = await s.buildTeamsFns(chief).assignTeam({ team: 'field-research', task: 'survey the wetland' })
      await settle()
      const child = s.sessions.get(started.sessionId) as Managed
      expect(child.delegation!.status).toBe('failed')
      expect(child.delegation!.summary).toContain('it could not start: connection not configured')
      expect(reportsTo(chief.id)).toHaveLength(1)
    })

    it('a turn that errors inside the started child ends its processing and reports one failure', async () => {
      const chief = session('chief')
      const s = sm as any
      s.keepBackgroundTasksAlive = true
      s.getOrCreateAgent = async () => ({
        getModel: () => 'claude-sonnet-4-6',
        setAllSources: () => {},
        getSessionId: () => 'sdk-session',
        forceAbort: () => {},
        chat: async function* () { throw new Error('model exploded') },
      })
      // Real admit/send for the child, the spy for reports to the chief
      const realAdmit = SessionManager.prototype.admitMessage
      s.admitMessage = async (sessionId: string, message: string, ...rest: unknown[]) => {
        if (sessionId === chief.id) {
          admitted.push({ sessionId, message })
          return { messageId: 'r', outcome: 'started' }
        }
        return realAdmit.call(sm, sessionId, message, ...(rest as []))
      }
      sm.onSessionComplete(evt => s.onDelegatedTurnEnded(evt))
      const started = await s.buildTeamsFns(chief).assignTeam({ team: 'field-research', task: 'survey the wetland' })
      const child = s.sessions.get(started.sessionId) as Managed
      await waitFor(() => child.delegation!.status !== 'running', 'the delegation to end')
      await settle()

      expect(child.isProcessing).toBe(false)
      expect(child.delegation!.status).toBe('failed')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('[Team update — FAILED]')
    })
  })

  describe('cascade', () => {
    it('a lead whose turn errors stops its running members, and sends no second report', async () => {
      const { chief, lead, m1, m2 } = tree()
      turnEnded({ sessionId: lead.id, reason: 'error' })
      await settle()

      expect(lead.delegation!.status).toBe('failed')
      expect(m1.delegation!.status).toBe('stopped')
      expect(m2.delegation!.status).toBe('stopped')
      expect(cancelled).toContainEqual({ sessionId: m1.id, origin: 'cascade' })
      expect(cancelled.some(c => c.sessionId === m2.id)).toBe(false) // idle: nothing to cancel
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('[Team update — FAILED]')
      // The members' stop reports are recorded on the failed lead without waking it
      expect(reportsTo(lead.id)).toHaveLength(0)
      expect(lead.deferredTeamReports).toHaveLength(2)
      expect(lead.messages.filter(m => m.role === 'info' && m.content.startsWith('[Team update]'))).toHaveLength(2)

      // The members' turns end later (interrupted, or even complete): nothing more is reported
      turnEnded({ sessionId: m1.id, reason: 'interrupted' })
      turnEnded({ sessionId: m2.id, finalText: 'late result' })
      await settle()
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(lead.id)).toHaveLength(0)
    })

    it('timeouts and interrupts cascade the same way', async () => {
      for (const reason of ['timeout', 'interrupted'] as const) {
        admitted = []
        const { chief, lead, m1 } = tree()
        turnEnded({ sessionId: lead.id, reason })
        await settle()
        expect(lead.delegation!.status).toBe(reason === 'timeout' ? 'failed' : 'stopped')
        expect(m1.delegation!.status).toBe('stopped')
        expect(reportsTo(chief.id)).toHaveLength(1)
        expect(reportsTo(lead.id)).toHaveLength(0)
      }
    })

    it('a hidden system turn does not revive a stopped or failed delegation; a real message does', () => {
      const { lead } = tree()
      lead.delegation = { ...lead.delegation!, status: 'failed', summary: 'Failed: x' }
      lead.turnFromUser = false
      ;(sm as any).markDelegationTurnStarted(lead)
      expect(lead.delegation!.status).toBe('failed')
      lead.turnFromUser = true
      ;(sm as any).markDelegationTurnStarted(lead)
      expect(lead.delegation!.status).toBe('running')
    })

    it('deleting a chief stops the whole tree below it and reports nothing to it', async () => {
      const { chief, lead, m1, m2 } = tree()
      await sm.deleteSession(chief.id)
      await settle()

      expect(lead.delegation!.status).toBe('stopped')
      expect(m1.delegation!.status).toBe('stopped')
      expect(m2.delegation!.status).toBe('stopped')
      expect(cancelled).toContainEqual({ sessionId: m1.id, origin: 'cascade' })
      expect(admitted).toHaveLength(0)
      expect(lead.delegation!.reportPending).toBeUndefined()
    })

    it('deleting a running lead fails it to its parent (once) and stops its members', async () => {
      const { chief, lead, m1 } = tree()
      await sm.deleteSession(lead.id)
      await settle()

      expect(m1.delegation!.status).toBe('stopped')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('its session was deleted')
      expect(reportsTo(lead.id)).toHaveLength(0)
    })

    it('archiving a running lead stops it (one stopped report) and its members (no wake-up)', async () => {
      const { chief, lead, m1, m2 } = tree()
      await sm.archiveSession(lead.id)
      await settle()

      expect(lead.delegation!.status).toBe('stopped')
      expect(m1.delegation!.status).toBe('stopped')
      expect(m2.delegation!.status).toBe('stopped')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('[Team update — stopped]')
      expect(reportsTo(lead.id)).toHaveLength(0)
    })

    it('archiving a chief stops what it delegated; their reports are recorded on it without a turn', async () => {
      const { chief, lead } = tree()
      await sm.archiveSession(chief.id)
      await settle()

      expect(lead.delegation!.status).toBe('stopped')
      expect(admitted).toHaveLength(0)
      expect(chief.deferredTeamReports).toHaveLength(1)
      expect(chief.deferredTeamReports![0]).toContain('[Team update — stopped]')
    })

    it('deleting a team stops its working sessions and what they delegated', async () => {
      const { chief, lead, m1 } = tree()
      const other = session('other', { parent: chief, team: ['lab', 'chemist'] })
      expect(sm.stopTeamSessions('ws-test', 'field-research')).toBeGreaterThanOrEqual(1)
      await settle()

      expect(lead.delegation!.status).toBe('stopped')
      expect(lead.delegation!.summary).toBe('Stopped: its team was deleted')
      expect(m1.delegation!.status).toBe('stopped')
      expect(other.delegation!.status).toBe('running')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(lead.id)).toHaveLength(0)
    })
  })

  describe('reports to stopped parents', () => {
    it('the user stopping the chief stops its teams; their reports wait for the next message', async () => {
      const { chief, lead, m1 } = tree()
      chief.isProcessing = true
      await sm.cancelProcessing(chief.id)
      await settle()

      expect(chief.stoppedByUser).toBe(true)
      expect(lead.delegation!.status).toBe('stopped')
      expect(m1.delegation!.status).toBe('stopped')
      expect(reportsTo(chief.id)).toHaveLength(0)
      expect(chief.deferredTeamReports).toHaveLength(1)

      // A member finishing later (re-messaged, say) is recorded too, not woken into a turn
      const late = session('late', { parent: chief, team: ['lab', 'chemist'] })
      ;(sm as any).finishDelegation(late, 'delivered', 'late analysis')
      await settle()
      expect(reportsTo(chief.id)).toHaveLength(0)
      expect(chief.deferredTeamReports).toHaveLength(2)

      // They go with the next turn, once
      const context = (sm as any).takeDeferredTeamReports(chief) as string
      expect(context).toContain('[Team update — stopped]')
      expect(context).toContain('late analysis')
      expect(chief.deferredTeamReports).toEqual([])
      expect(existsSync(deferredFile(chief))).toBe(false)
      // ...an auth retry of that turn carries them again, the next turn doesn't
      expect((sm as any).takeDeferredTeamReports(chief, true)).toBe(context)
      expect((sm as any).takeDeferredTeamReports(chief)).toBeNull()
    })

    it('Stop on an idle lead waiting for its members stops it and them', async () => {
      const { chief, lead, m1 } = tree()
      await sm.cancelProcessing(lead.id)
      await settle()

      expect(lead.delegation!.status).toBe('stopped')
      expect(m1.delegation!.status).toBe('stopped')
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(lead.id)).toHaveLength(0)
    })

    it('a silent stop (a redirect) or a stop of an idle session without team work changes nothing', async () => {
      const { lead, m1 } = tree()
      lead.isProcessing = true
      await sm.cancelProcessing(lead.id, true)
      expect(lead.stoppedByUser).toBeUndefined()
      expect(m1.delegation!.status).toBe('running')

      const plain = session('plain')
      await sm.cancelProcessing(plain.id)
      expect(plain.stoppedByUser).toBeUndefined()
    })

    // reportDeferral also covers a parent whose OWN assignment ended, with neither the archived nor
    // the stoppedByUser flag set (e.g. a lead the watchdog failed, or one stopped by its chief)
    for (const status of ['stopped', 'failed'] as const) {
      it(`a report to a lead whose own assignment ${status} is recorded without a turn`, async () => {
        const chief = session('chief')
        const lead = session('lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team', status } })
        const member = session('member', { parent: lead, team: ['field-research', 'ecologist'] })
        expect(lead.isArchived).toBeFalsy()
        expect(lead.stoppedByUser).toBeUndefined()

        ;(sm as any).finishDelegation(member, 'delivered', 'plot survey done')
        await settle()

        expect(member.delegation!.status).toBe('delivered')
        expect(reportsTo(lead.id)).toHaveLength(0)
        expect(lead.deferredTeamReports).toHaveLength(1)
        expect(lead.deferredTeamReports![0]).toContain('plot survey done')
        expect(member.delegation!.reportPending).toBeUndefined()
        // The lead's own state is untouched by the report
        expect(lead.delegation!.status).toBe(status)
      })
    }

    it('a report to a lead whose assignment is still running is delivered as a turn', async () => {
      const chief = session('chief')
      const lead = session('lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team' } })
      const member = session('member', { parent: lead, team: ['field-research', 'ecologist'] })

      ;(sm as any).finishDelegation(member, 'delivered', 'plot survey done')
      await settle()

      expect(reportsTo(lead.id)).toHaveLength(1)
      expect(lead.deferredTeamReports ?? []).toHaveLength(0)
    })

    it('a user message clears the stop marker', async () => {
      const chief = session('chief')
      chief.stoppedByUser = true
      const s = sm as any
      s.getOrCreateAgent = async () => ({
        getModel: () => 'claude-sonnet-4-6',
        setAllSources: () => {},
        getSessionId: () => 'sdk-session',
        forceAbort: () => {},
        chat: async function* () { yield { type: 'complete' } },
      })
      await sm.sendMessage(chief.id, 'carry on')
      expect(chief.stoppedByUser).toBeUndefined()
    })
  })

  describe('handover', () => {
    it('the chief gets one report, from the new team; the handover notice is recorded without a turn', async () => {
      const chief = session('chief')
      const teamA = session('team-a', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team' } })
      const s = sm as any
      const started = await s.buildTeamsFns(teamA).handoverToTeam({ team: 'lab', task: 'analyse the samples', summary: 'samples collected' })
      await settle()
      const teamB = s.sessions.get(started.sessionId) as Managed

      expect(teamA.delegation!.status).toBe('delivered')
      expect(teamA.delegation!.summary).toBe(`Handed over to Lab Analysis: Lab Chemist (session ${teamB.id})`)
      expect(teamB.parentSessionId).toBe(chief.id)
      expect(reportsTo(chief.id)).toHaveLength(0)
      expect(chief.deferredTeamReports).toHaveLength(1)
      expect(chief.deferredTeamReports![0]).toContain('[Team update — handed over]')

      // Team A's turn ends with its partial result: not reported
      turnEnded({ sessionId: teamA.id, finalText: 'partial field notes' })
      await settle()
      expect(reportsTo(chief.id)).toHaveLength(0)

      // Team B delivers: the one report
      turnEnded({ sessionId: teamB.id, finalText: 'analysis complete' })
      await settle()
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('Lab Chemist')
      expect(reportsTo(chief.id)[0]!.message).toContain('analysis complete')
    })
  })

  describe('handover with members still working', () => {
    it('stops the caller\'s members without waking it; the chief still gets one report, from the new team', async () => {
      const chief = session('chief')
      const teamA = session('team-a', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team' } })
      const member = session('member', { parent: teamA, team: ['field-research', 'ecologist'], processing: true })
      const s = sm as any
      const started = await s.buildTeamsFns(teamA).handoverToTeam({ team: 'lab', task: 'analyse the samples', summary: 'samples collected' })
      await settle()
      const teamB = s.sessions.get(started.sessionId) as Managed

      expect(member.delegation!.status).toBe('stopped')
      expect(member.delegation!.summary).toBe('Stopped: the work was handed over to Lab Analysis')
      expect(cancelled).toContainEqual({ sessionId: member.id, origin: 'cascade' })
      expect(teamB.delegation!.status).toBe('running') // the new team reports to the chief: not stopped
      // The member's stop report is recorded on team A without a turn
      expect(reportsTo(teamA.id)).toHaveLength(0)
      expect(teamA.deferredTeamReports).toHaveLength(1)

      // The member's turn ends, team A's turn ends: nothing reaches the chief
      turnEnded({ sessionId: member.id, reason: 'interrupted' })
      turnEnded({ sessionId: teamA.id, finalText: 'partial field notes' })
      await settle()
      expect(reportsTo(chief.id)).toHaveLength(0)
      expect(reportsTo(teamA.id)).toHaveLength(0)

      turnEnded({ sessionId: teamB.id, finalText: 'analysis complete' })
      await settle()
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('Lab Chemist')
    })
  })

  describe('deferred reports storage', () => {
    it('live in the session folder, survive a reload, and never ride in the session header or metadata', async () => {
      const chief = session('chief')
      chief.isArchived = true
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'] })
      ;(sm as any).finishDelegation(member, 'delivered', 'the full survey')
      await settle()

      expect(JSON.parse(readFileSync(deferredFile(chief), 'utf-8')).filter((entry: unknown) => typeof entry === 'string')).toHaveLength(1)
      expect('deferredTeamReports' in pickSessionFields(chief)).toBe(false)
      const listed = sm.getSessions().find(x => x.id === chief.id)!
      expect('deferredTeamReports' in listed).toBe(false)
      expect(JSON.stringify(listed)).not.toContain('the full survey')

      // A reload (new in-memory session, cache empty) reads them back
      const reloaded = createManagedSession({ id: chief.id, name: chief.id }, workspace() as never, { messagesLoaded: true })
      ;(sm as any).sessions.set(chief.id, reloaded)
      const context = (sm as any).takeDeferredTeamReports(reloaded) as string
      expect(context).toContain('the full survey')
      expect(existsSync(deferredFile(chief))).toBe(false)
    })
  })

  describe('reportPending', () => {
    it('gives an idle lead time to receive its last child report', async () => {
      const { lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      lead.delegation = { ...lead.delegation!, updatedAt: Date.now() - 600_000 }
      turnEnded({ sessionId: m1.id, finalText: 'done' })
      ;(sm as any).checkStalledDelegations()
      expect(lead.delegation!.status).toBe('running')
      await settle()
      expect(reportsTo(lead.id)).toHaveLength(1)
    })

    it('gives recovered pending reports a bounded grace period', async () => {
      const { lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      lead.delegation = { ...lead.delegation!, updatedAt: 1 }
      m1.delegation = { ...m1.delegation!, status: 'delivered', reportPending: true, updatedAt: 1 }
      let release!: () => void
      let blocked = false
      ;(sm as any).flushSession = () => {
        if (blocked) return Promise.resolve()
        blocked = true
        return new Promise<void>(resolve => { release = resolve })
      }
      const recovery = (sm as any).resendPendingReports()
      ;(sm as any).checkStalledDelegations()
      expect(lead.delegation!.status).toBe('running')
      lead.delegation = { ...lead.delegation!, updatedAt: Date.now() - 600_000 }
      ;(sm as any).checkStalledDelegations()
      expect(lead.delegation!.status).toBe('failed')
      await waitFor(() => !!release, 'recovery flush')
      release()
      await recovery
    })

    it('keeps a waiting lead available for manual continuation when the last report reaches its cap', async () => {
      const { lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      m1.delegation = { ...m1.delegation!, rounds: 5 }
      turnEnded({ sessionId: lead.id, finalText: 'INTERIM' })
      expect(lead.delegation!.childReportWait).toBe('children')
      turnEnded({ sessionId: m1.id, finalText: 'done' })
      await settle()
      expect(reportsTo(lead.id)).toHaveLength(0)
      expect(lead.deferredTeamReports).toHaveLength(1)
      expect(lead.delegation!.childReportWait).toBe('manual')
      lead.delegation = { ...lead.delegation!, updatedAt: 1 }
      ;(sm as any).checkStalledDelegations()
      expect(lead.delegation!.status).toBe('running')
      ;(sm as any).markDelegationTurnStarted(lead)
      expect(lead.delegation!.childReportWait).toBeUndefined()
    })

    it('does not turn an error-only completed turn into a wait for children', async () => {
      const { lead } = tree()
      lead.messages.push({ id: 'failure', role: 'error', content: 'provider failed', timestamp: 1 } as never)
      turnEnded({ sessionId: lead.id })
      expect(lead.delegation!.status).toBe('failed')
      await settle()
    })

    it('keeps the last capped child finishing during completion cleanup', async () => {
      const { chief, lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      m1.delegation = { ...m1.delegation!, rounds: 5 }
      lead.isProcessing = true
      lead.messages.push({ id: 'final', role: 'assistant', content: 'INTERIM', timestamp: 1 } as never)
      let release!: () => void
      let entered = false
      ;(sm as any).getBrowserPaneManagerForSession = () => ({
        clearVisualsForSession: () => { if (entered) return Promise.resolve(); entered = true; return new Promise<void>(resolve => { release = resolve }) },
        unbindAllForSession: () => {},
      })
      sm.onSessionComplete(evt => (sm as any).onDelegatedTurnEnded(evt))
      const done = (sm as any).onProcessingStopped(lead.id, 'complete')
      await waitFor(() => entered, 'completion cleanup')
      turnEnded({ sessionId: m1.id, finalText: 'done' })
      await waitFor(() => !!lead.deferredTeamReports?.length, 'capped report')
      release()
      await done
      expect(lead.delegation!.status).toBe('running')
      expect(lead.delegation!.childReportWait).toBe('manual')
      expect(reportsTo(chief.id)).toHaveLength(0)
    })

    it('does not suppress a final when an unrelated capped child appears after the stop boundary', async () => {
      const { chief, lead, m1, m2 } = tree()
      m1.delegation = { ...m1.delegation!, status: 'delivered' }
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      lead.isProcessing = true
      lead.messages.push({ id: 'final', role: 'assistant', content: 'Final result', timestamp: 1 } as never)
      let release!: () => void
      let entered = false
      ;(sm as any).getBrowserPaneManagerForSession = () => ({
        clearVisualsForSession: () => { if (entered) return Promise.resolve(); entered = true; return new Promise<void>(resolve => { release = resolve }) },
        unbindAllForSession: () => {},
      })
      sm.onSessionComplete(evt => (sm as any).onDelegatedTurnEnded(evt))
      const done = (sm as any).onProcessingStopped(lead.id, 'complete')
      await waitFor(() => entered, 'completion cleanup')
      const late = session('late', { parent: lead, delegation: { rounds: 5 } })
      turnEnded({ sessionId: late.id, finalText: 'late report' })
      await waitFor(() => !!lead.deferredTeamReports?.length, 'late report')
      release()
      await done
      await settle()
      expect(lead.delegation!.status).toBe('delivered')
      expect(reportsTo(chief.id)).toHaveLength(1)
    })

    it('passes a held report to a real continuation only once and pushes manual-wait changes', async () => {
      const { lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      m1.delegation = { ...m1.delegation!, rounds: 5 }
      const events: any[] = []
      sm.setEventSink((...args: any[]) => { events.push(args[2]) })
      turnEnded({ sessionId: lead.id, finalText: 'INTERIM' })
      turnEnded({ sessionId: m1.id, finalText: 'unique held report' })
      await settle()
      const contexts: string[] = []
      ;(sm as any).getOrCreateAgent = async () => ({
        getModel: () => 'claude-sonnet-4-6', setAllSources: () => {}, getSessionId: () => 'sdk-session', forceAbort: () => {},
        chat: async function* (_text: string, _attachments: unknown, options: any) { contexts.push(options?.turnContext ?? ''); yield { type: 'complete' } },
      })
      await sm.sendMessage(lead.id, '/compact')
      await settle()
      expect(lead.delegation!.childReportWait).toBe('manual')
      await sm.sendMessage(lead.id, 'continue')
      await settle()
      await sm.sendMessage(lead.id, 'continue again')
      await settle()
      expect(contexts).toHaveLength(3)
      expect(contexts[0]).not.toContain('unique held report')
      expect(contexts[1]).toContain('unique held report')
      expect(contexts[2]).not.toContain('unique held report')
      expect(lead.delegation!.childReportWait).toBeUndefined()
      expect(events.some(e => e?.type === 'session_metadata_changed' && e.changes?.delegation?.childReportWait === 'manual')).toBe(true)
      expect(events.some(e => e?.type === 'session_metadata_changed' && !e.changes?.delegation?.childReportWait)).toBe(true)
    })

    it('does not include a private child identity or text in the manual-wait metadata event', async () => {
      const chief = session('chief')
      const lead = session('lead', { parent: chief, delegation: { kind: 'team' } })
      const member = session('private-member-secret-id', { parent: lead, delegation: { rounds: 5 } })
      member.isPrivate = true
      const events: any[] = []
      sm.setEventSink((...args: any[]) => { events.push(args[2]) })
      turnEnded({ sessionId: lead.id, finalText: 'INTERIM' })
      turnEnded({ sessionId: member.id, finalText: 'private survey secret' })
      await settle()
      const event = events.find(e => e?.type === 'session_metadata_changed' && e.sessionId === lead.id && e.changes?.delegation?.childReportWait === 'manual')
      expect(event).toBeDefined()
      expect(JSON.stringify(event)).not.toContain(member.id)
      expect(JSON.stringify(event)).not.toContain('private survey secret')
      expect(lead.deferredTeamReports![0]).not.toContain('private survey secret')
    })

    it('does not retain an old parent wait marker on a repeated child turn', async () => {
      const { lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      turnEnded({ sessionId: lead.id, finalText: 'INTERIM' })
      const wait = (sm as any).readChildReportWait(lead)
      const digest = (sm as any).childWaitDigest(wait.token, m1.id)
      expect(wait.members).toContain(digest)
      turnEnded({ sessionId: m1.id, finalText: 'done' })
      await settle()
      ;(sm as any).markDelegationTurnStarted(m1)
      expect((sm as any).readChildReportWait(lead).members).not.toContain(digest)
    })

    it('allows an idle manually waiting lead to be stopped', async () => {
      const { chief, lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      m1.delegation = { ...m1.delegation!, rounds: 5 }
      turnEnded({ sessionId: lead.id, finalText: 'INTERIM' })
      turnEnded({ sessionId: m1.id, finalText: 'done' })
      await settle()
      expect(lead.delegation!.childReportWait).toBe('manual')
      await sm.cancelProcessing(lead.id)
      expect(lead.delegation!.status).toBe('stopped')
      await settle()
      expect(reportsTo(chief.id)).toHaveLength(1)
    })

    it('recovers the capped wait after the report was stored but its pending flag survived', async () => {
      const { lead, m1, m2 } = tree()
      m2.delegation = { ...m2.delegation!, status: 'delivered' }
      m1.delegation = { ...m1.delegation!, rounds: 5 }
      turnEnded({ sessionId: lead.id, finalText: 'INTERIM' })
      turnEnded({ sessionId: m1.id, finalText: 'done' })
      await settle()
      lead.delegation = { ...lead.delegation!, childReportWait: 'children', updatedAt: 1 }
      const wait = (sm as any).readChildReportWait(lead)
      ;(sm as any).writeChildReportWait(lead, { ...wait, state: 'children' })
      m1.delegation = { ...m1.delegation!, reportPending: true }
      await (sm as any).resendPendingReports()
      expect(lead.delegation!.childReportWait).toBe('manual')
      expect(lead.deferredTeamReports).toHaveLength(1)
      expect(reportsTo(lead.id)).toHaveLength(0)
      expect(m1.delegation!.reportPending).toBeUndefined()
    })

    it('is on the delegation before the report is admitted, and cleared after', async () => {
      const chief = session('chief')
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'] })
      let pendingAtAdmission: boolean | undefined
      admitImpl = async () => {
        pendingAtAdmission = member.delegation!.reportPending
        return { messageId: 'r', outcome: 'started' }
      }
      ;(sm as any).finishDelegation(member, 'delivered', 'done')
      expect(member.delegation!.reportPending).toBe(true)
      await settle()
      expect(pendingAtAdmission).toBe(true)
      expect(member.delegation!.reportPending).toBeUndefined()
    })

    it('stays set when admission fails, and the startup re-send delivers it exactly once', async () => {
      const chief = session('chief')
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'] })
      member.messages.push(
        { id: 'u1', role: 'user', content: 'survey the wetland', timestamp: 1 } as never,
        { id: 'a1', role: 'assistant', content: 'The full wetland survey report.', timestamp: 2 } as never,
      )
      admitImpl = async () => { throw new Error('server shutting down') }
      ;(sm as any).finishDelegation(member, 'delivered', 'The full wetland survey report.')
      await settle()
      expect(member.delegation!.reportPending).toBe(true)

      // "Restart": the re-send rebuilds the report from the session
      admitImpl = null
      admitted = []
      await (sm as any).resendPendingReports()
      await (sm as any).resendPendingReports()
      expect(reportsTo(chief.id)).toHaveLength(1)
      expect(reportsTo(chief.id)[0]!.message).toContain('The full wetland survey report.')
      expect(member.delegation!.reportPending).toBeUndefined()
    })

    it('a re-send is skipped when the parent already has the report (crash after admission)', async () => {
      const chief = session('chief')
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'] })
      member.delegation = { ...member.delegation!, status: 'delivered', summary: 'done', reportPending: true, updatedAt: 1_000 }
      chief.messages.push({ id: 'r1', role: 'user', content: `[Team update — delivered] Field Ecologist (Surveys, Field Research) finished "member work" (session ${member.id}).`, timestamp: 2_000 } as never)

      await (sm as any).resendPendingReports()
      expect(admitted).toHaveLength(0)
      expect(member.delegation!.reportPending).toBeUndefined()
    })

    it('a stale flag on a delegation that is running again, or whose parent is gone, is cleared without a report', async () => {
      const chief = session('chief')
      const again = session('again', { parent: chief, team: ['field-research', 'ecologist'] })
      again.delegation = { ...again.delegation!, reportPending: true }
      const orphan = session('orphan', { team: ['field-research', 'ecologist'], delegation: { status: 'failed', reportPending: true } })
      orphan.parentSessionId = 'deleted-parent'

      await (sm as any).resendPendingReports()
      expect(admitted).toHaveLength(0)
      expect(again.delegation!.reportPending).toBeUndefined()
      expect(orphan.delegation!.reportPending).toBeUndefined()
    })

    it('a re-send to a parent that must not be woken is recorded without a turn', async () => {
      const chief = session('chief')
      chief.isArchived = true
      const member = session('member', { parent: chief, team: ['field-research', 'ecologist'], delegation: { status: 'failed', summary: 'Failed: boom', reportPending: true } })

      await (sm as any).resendPendingReports()
      expect(admitted).toHaveLength(0)
      expect(chief.deferredTeamReports).toHaveLength(1)
      expect(chief.deferredTeamReports![0]).toContain('Reason: boom')
      expect(member.delegation!.reportPending).toBeUndefined()
    })
  })
})
