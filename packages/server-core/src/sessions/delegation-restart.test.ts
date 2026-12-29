import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setPermissionMode } from '@craft-agent/shared/agent'
import { listSessionsAsync } from '@craft-agent/shared/sessions'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import { SessionManager, createManagedSession } from './SessionManager.ts'

/**
 * #23: what holds a team report back from waking a session survives a restart. Sessions are written
 * to disk for real; a "restart" is a new SessionManager ingesting the workspace's sessions from disk
 * (the startup path) and re-sending the reports still pending.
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
    profiles: [{ id: 'chemist', name: 'Lab Chemist', role: 'Analysis', sources: [], skills: [], instructions: '', path: '/p/chem.md' }],
  },
]

type Managed = ReturnType<typeof createManagedSession>

// Report delivery and session persistence both outlive the synchronous turn-ending callback.
// Drain their actual work instead of guessing how long fsync and admission will take.
const tracked: SessionManager[] = []
const settle = async () => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const drain = async () => {
    for (;;) {
      const chains = tracked.flatMap(sm => [...(sm as any).reportChains.values()] as Promise<void>[])
      await Promise.all(chains)
      for (const sm of tracked) for (const id of (sm as any).sessions.keys()) await (sm as any).flushSession(id)
      if (tracked.every(sm => (sm as any).reportChains.size === 0)) return
    }
  }
  try {
    await Promise.race([drain(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out draining report delivery and persistence')), 10_000)
    })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}


describe('delegation state across a restart (#23)', () => {
  let tmpRoot: string
  let admitted: Array<{ sessionId: string; message: string }>
  let seq = 0

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-delegation-restart-'))
    admitted = []
  })

  afterEach(async () => {
    try {
      await settle()
      rmSync(tmpRoot, { recursive: true, force: true })
    } finally {
      tracked.length = 0
    }
  })

  const workspace = () => ({ id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: 1 })

  /** A SessionManager that persists for real; reports are captured instead of started. */
  function manager(): SessionManager {
    const sm = new SessionManager()
    tracked.push(sm)
    const s = sm as any
    s.loadTeamsSafe = () => TEAMS
    s.existingSourceSlugs = () => []
    s.decisionFeatureActive = () => false
    s.applyTurnOutcome = async () => {}
    s.refreshTitleIfDrifted = async () => {}
    s.admitMessage = async (sessionId: string, message: string) => {
      admitted.push({ sessionId, message })
      return { messageId: `m-${admitted.length}`, outcome: 'started' }
    }
    const realCancel = s.cancelProcessing.bind(sm)
    s.cancelProcessing = async (sessionId: string, silent?: boolean, origin?: 'user' | 'cascade') => {
      if (origin === 'cascade') return
      return realCancel(sessionId, silent, origin)
    }
    s.createSession = async (_workspaceId: string, options: { parentSessionId?: string }) => {
      const id = `child-${++seq}`
      s.sessions.set(id, createManagedSession({ id, name: id, parentSessionId: options.parentSessionId, workspaceRootPath: tmpRoot } as never, workspace() as never, { messagesLoaded: true }))
      setPermissionMode(id, 'allow-all')
      return { id }
    }
    sm.setEventSink(() => {})
    return sm
  }

  function session(sm: SessionManager, id: string, opts: { parent?: Managed; team?: [string, string]; delegation?: Partial<SessionDelegation>; processing?: boolean } = {}): Managed {
    const managed = createManagedSession({ id, name: id, workspaceRootPath: tmpRoot } as never, workspace() as never, { messagesLoaded: true })
    if (opts.parent) managed.parentSessionId = opts.parent.id
    if (opts.team) managed.team = { teamSlug: opts.team[0], profileId: opts.team[1] }
    if (opts.delegation || opts.parent) {
      managed.delegation = { kind: 'member', title: `${id} work`, task: 't', status: 'running', startedAt: 1, updatedAt: Date.now(), ...opts.delegation }
    }
    if (opts.processing) managed.isProcessing = true
    ;(sm as any).sessions.set(id, managed)
    ;(sm as any).persistSession(managed)
    setPermissionMode(id, 'allow-all')
    return managed
  }

  /** Everything this manager holds is on disk (what survived the "crash"). */
  async function flushAll(sm: SessionManager): Promise<void> {
    for (const id of (sm as any).sessions.keys()) await (sm as any).flushSession(id)
  }

  /** A new manager that loads the workspace's sessions from disk, as at startup. */
  async function restart(): Promise<SessionManager> {
    const sm = manager()
    ;(sm as any).ingestWorkspaceSessions(workspace(), await listSessionsAsync(tmpRoot))
    return sm
  }

  const get = (sm: SessionManager, id: string) => (sm as any).sessions.get(id) as Managed
  const reportsTo = (id: string) => admitted.filter(a => a.sessionId === id)
  const turnEnded = (sm: SessionManager, sessionId: string, finalText: string) =>
    (sm as any).onDelegatedTurnEnded({ sessionId, workspaceId: 'ws-test', reason: 'complete', finalText, fromUser: true })

  it('keeps a capped member report and manual wait across restart', async () => {
    const before = manager()
    const chief = session(before, 'chief')
    const lead = session(before, 'lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team' } })
    const member = session(before, 'member', { parent: lead, team: ['field-research', 'ecologist'], delegation: { rounds: 5 } })
    turnEnded(before, lead.id, 'INTERIM')
    turnEnded(before, member.id, 'done')
    await settle()
    await flushAll(before)
    const after = await restart()
    expect(get(after, 'lead').delegation?.childReportWait).toBe('manual')
    expect((after as any).readDeferredTeamReports(get(after, 'lead'))).toHaveLength(1)
    get(after, 'lead').delegation = { ...get(after, 'lead').delegation!, updatedAt: 1 }
    ;(after as any).checkStalledDelegations()
    expect(get(after, 'lead').delegation?.status).toBe('running')
    expect(reportsTo('chief')).toHaveLength(0)
  })

  it('recovers a cap held during completion cleanup without replay or a false failure', async () => {
    const before = manager()
    const chief = session(before, 'chief')
    const lead = session(before, 'lead', { parent: chief, delegation: { kind: 'team' }, processing: true })
    const member = session(before, 'member', { parent: lead, delegation: { rounds: 5 } })
    lead.messages.push({ id: 'final', role: 'assistant', content: 'INTERIM', timestamp: 1 } as never)
    let release!: () => void
    let entered = false
    ;(before as any).getBrowserPaneManagerForSession = () => ({
      clearVisualsForSession: () => { if (entered) return Promise.resolve(); entered = true; return new Promise<void>(resolve => { release = resolve }) },
      unbindAllForSession: () => {},
    })
    before.onSessionComplete(evt => (before as any).onDelegatedTurnEnded(evt))
    const done = (before as any).onProcessingStopped(lead.id, 'complete')
    expect(entered).toBe(true)
    turnEnded(before, member.id, 'done')
    await settle()
    await flushAll(before)
    const after = await restart()
    expect(get(after, 'lead').delegation?.childReportWait).toBe('manual')
    await (after as any).resendPendingReports()
    expect((after as any).readDeferredTeamReports(get(after, 'lead'))).toHaveLength(1)
    expect(reportsTo('chief')).toHaveLength(0)
    release()
    await done
  })

  it('recovers the parent-owned snapshot when the parent header has not been written', async () => {
      const before = manager()
      const chief = session(before, 'chief')
      const lead = session(before, 'lead', { parent: chief, delegation: { kind: 'team' } })
      session(before, 'member', { parent: lead, delegation: { rounds: 5 } })
      await flushAll(before)
      ;(before as any).persistSession = () => {}
      ;(before as any).markWaitingForChildren(lead)
      expect(readFileSync((before as any).childWaitPath(lead), 'utf8')).not.toContain('"member"')
      const after = await restart()
      turnEnded(after, 'member', 'done')
      await settle()
      expect(get(after, 'lead').delegation!.childReportWait).toBe('manual')
      expect(reportsTo('chief')).toHaveLength(0)
  })

  it('does not revive a cleared wait from a stale parent header', async () => {
    const before = manager()
    const chief = session(before, 'chief')
    const lead = session(before, 'lead', { parent: chief, delegation: { kind: 'team' } })
    const member = session(before, 'member', { parent: lead, delegation: { rounds: 5 } })
    turnEnded(before, lead.id, 'INTERIM')
    turnEnded(before, member.id, 'done')
    await settle()
    await flushAll(before)
    const wait = (before as any).readChildReportWait(lead)
    ;(before as any).writeChildReportWait(lead, { ...wait, state: 'clear' })
    const after = await restart()
    expect(get(after, 'lead').delegation!.childReportWait).toBeUndefined()
  })

  it('does not trust a copied wait header without its internal snapshot', async () => {
    const before = manager()
    const chief = session(before, 'chief')
    session(before, 'lead', { parent: chief, delegation: { kind: 'team', childReportWait: 'manual' } })
    await flushAll(before)
    const after = await restart()
    expect(get(after, 'lead').delegation!.childReportWait).toBeUndefined()
  })

  it('waits for a gated child flush before checking the deferred handover report', async () => {
    const sm = manager()
    const chief = session(sm, 'chief')
    const team = session(sm, 'team-a', { parent: chief, delegation: { kind: 'team', status: 'delivered', handedOverTo: 'Lab Analysis' } })
    const member = session(sm, 'member', { parent: team, delegation: { updatedAt: Date.now() - 600000 } })
    await flushAll(sm)
    let release!: () => void
    let entered!: () => void
    const enteredGate = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const original = (sm as any).flushSession.bind(sm)
    ;(sm as any).flushSession = async (id: string) => { if (id === 'member') { entered(); await gate }; return original(id) }
    ;(sm as any).checkStalledDelegations()
    await enteredGate
    const draining = settle()
    try {
      expect(member.delegation!.reportPending).toBe(true)
      expect((sm as any).readDeferredTeamReports(team)).toHaveLength(0)
      // The old 400 ms sleep could finish while the flush was still blocked.
      const returnedEarly = await Promise.race([
        draining.then(() => true),
        new Promise<false>(resolve => setTimeout(() => resolve(false), 600)),
      ])
      expect(returnedEarly).toBe(false)
    } finally {
      release()
    }
    await draining
    expect((sm as any).readDeferredTeamReports(team)).toHaveLength(1)
    expect(admitted).toHaveLength(0)
    expect(member.delegation!.reportPending).toBeUndefined()
    await flushAll(sm)
    const reloaded = await restart()
    await (reloaded as any).resendPendingReports()
    await settle()
    expect((reloaded as any).readDeferredTeamReports(get(reloaded, 'team-a'))).toHaveLength(1)
    expect(admitted).toHaveLength(0)
    expect(get(reloaded, 'member').delegation!.reportPending).toBeUndefined()
  }, 20000)

  it('does not duplicate a deferred report when interrupted before clearing its pending marker', async () => {
    const before = manager()
    const chief = session(before, 'chief')
    const team = session(before, 'team-a', { parent: chief, delegation: { kind: 'team', status: 'delivered', handedOverTo: 'Lab Analysis' } })
    const member = session(before, 'member', { parent: team, delegation: { updatedAt: Date.now() - 600000 } })
    await flushAll(before)
    ;(before as any).clearReportPending = () => {}
    ;(before as any).checkStalledDelegations()
    await settle()
    expect((before as any).readDeferredTeamReports(team)).toHaveLength(1)
    expect(member.delegation!.reportPending).toBe(true)
    await flushAll(before)
    const after = await restart()
    await (after as any).resendPendingReports()
    await settle()
    await (after as any).resendPendingReports()
    await settle()
    expect((after as any).readDeferredTeamReports(get(after, 'team-a'))).toHaveLength(1)
    expect(get(after, 'member').delegation!.reportPending).toBeUndefined()
    expect(admitted).toHaveLength(0)
  }, 20000)

  describe('handover', () => {
    it('a member report recovered after a crash never wakes the handed-over session; the chief gets one report', async () => {
      const before = manager()
      const chief = session(before, 'chief')
      const teamA = session(before, 'team-a', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team' } })
      session(before, 'member', { parent: teamA, team: ['field-research', 'ecologist'], processing: true })
      // Crash right after the stopped member is on disk, before its report was handed over
      ;(before as any).deliverReport = async (child: Managed) => { await (before as any).flushSession(child.id) }
      const started = await (before as any).buildTeamsFns(teamA).handoverToTeam({ team: 'lab', task: 'analyse the samples', summary: 'samples collected' })
      await settle()
      await flushAll(before)

      const after = await restart()
      expect(get(after, 'team-a').delegation).toMatchObject({ status: 'delivered', handedOverTo: 'Lab Analysis' })
      expect(get(after, 'member').delegation).toMatchObject({ status: 'stopped', reportPending: true, deferReport: 'the work was handed over to Lab Analysis' })

      await (after as any).resendPendingReports()
      await settle()
      expect(reportsTo('team-a')).toHaveLength(0)
      expect(get(after, 'member').delegation!.reportPending).toBeUndefined()
      expect((after as any).readDeferredTeamReports(get(after, 'team-a'))).toHaveLength(1)

      turnEnded(after, 'team-a', 'partial field notes')
      turnEnded(after, started.sessionId, 'analysis complete')
      await settle()
      expect(reportsTo('chief')).toHaveLength(1)
      expect(reportsTo('chief')[0]!.message).toContain('Lab Chemist')
      expect(reportsTo('team-a')).toHaveLength(0)
    })

    it('even when the member\'s stop never reached disk, its later failure is recorded on the handed-over session without a turn', async () => {
      const sm = manager()
      const chief = session(sm, 'chief')
      const teamA = session(sm, 'team-a', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team', status: 'delivered', handedOverTo: 'Lab Analysis' } })
      const member = session(sm, 'member', { parent: teamA, team: ['field-research', 'ecologist'], delegation: { updatedAt: Date.now() - 10 * 60_000 } })

      ;(sm as any).checkStalledDelegations()
      await settle()
      expect(member.delegation!.status).toBe('failed')
      expect(admitted).toHaveLength(0)
      expect((sm as any).readDeferredTeamReports(teamA)).toHaveLength(1)
    })

    it('a handed-over session that is messaged again runs again: the marker clears and its next report goes up', async () => {
      const sm = manager()
      const chief = session(sm, 'chief')
      const teamA = session(sm, 'team-a', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team', status: 'delivered', handedOverTo: 'Lab Analysis' } })
      teamA.turnFromUser = true
      ;(sm as any).markDelegationTurnStarted(teamA)
      expect(teamA.delegation!.handedOverTo).toBeUndefined()
      turnEnded(sm, 'team-a', 'follow-up done')
      await settle()
      expect(reportsTo('chief')).toHaveLength(1)
    })
  })

  describe('worker task', () => {
    const result = (text: string) => `Done.\n\n\`\`\`worker-result\n${text}\n\`\`\``

    /** A worker task (kind 'worker', no team binding) whose final reply is on disk. */
    function workerTask(sm: SessionManager, parent: Managed, final: string, over: Partial<SessionDelegation> = {}): Managed {
      const w = session(sm, 'worker-task', {
        parent,
        delegation: {
          kind: 'worker', depth: 3, status: 'running', rounds: 0,
          worker: { teamSlug: 'field-research', memberId: 'ecologist', workerId: 'tidier', connection: 'c', model: 'm', modeCeiling: 'ask', sourceCeiling: [] },
          ...over,
        },
      })
      w.messages.push({ id: 'a1', role: 'assistant', content: final, timestamp: 1 } as never)
      setPermissionMode('worker-task', 'ask') // at its ceiling (R15 would otherwise fail the task at finish)
      ;(sm as any).persistSession(w)
      return w
    }

    it('a report interrupted by a crash is re-sent once, formatted as a worker result, and never twice', async () => {
      const before = manager()
      const chief = session(before, 'chief')
      const lead = session(before, 'lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team', depth: 1 } })
      const member = session(before, 'member', { parent: lead, team: ['field-research', 'ecologist'], delegation: { depth: 2 } })
      const w = workerTask(before, member, result('{"outcome":"pass","note":"tidied 3 files"}'))
      // Crash after the outcome is on disk, before the report reached the member
      ;(before as any).deliverReport = async (child: Managed) => { await (before as any).flushSession(child.id) }
      ;(before as any).finishDelegation(w, 'delivered', result('{"outcome":"pass","note":"tidied 3 files"}'))
      await settle()
      await flushAll(before)

      const after = await restart()
      expect(get(after, 'worker-task').delegation).toMatchObject({ kind: 'worker', status: 'delivered', reportPending: true, worker: { workerId: 'tidier', result: { outcome: 'pass' } } })
      await (after as any).resendPendingReports()
      await settle()
      const sent = reportsTo('member')
      expect(sent).toHaveLength(1)
      expect(sent[0]!.message).toContain('tidier (worker, Field Research) finished')
      expect(sent[0]!.message).toContain('Worker result: PASS')
      expect(sent[0]!.message).toContain('tidied 3 files')
      expect(get(after, 'worker-task').delegation!.reportPending).toBeUndefined()

      // A second re-send finds nothing pending: exactly once
      await (after as any).resendPendingReports()
      await settle()
      expect(reportsTo('member')).toHaveLength(1)
    })

    it('a recovered report without a valid block is flagged UNSTRUCTURED, not passed through as a result', async () => {
      const before = manager()
      const chief = session(before, 'chief')
      const lead = session(before, 'lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team', depth: 1 } })
      const member = session(before, 'member', { parent: lead, team: ['field-research', 'ecologist'], delegation: { depth: 2 } })
      const w = workerTask(before, member, 'All good, trust me.')
      ;(before as any).deliverReport = async (child: Managed) => { await (before as any).flushSession(child.id) }
      ;(before as any).finishDelegation(w, 'delivered', 'All good, trust me.')
      await flushAll(before)

      const after = await restart()
      await (after as any).resendPendingReports()
      await settle()
      expect(reportsTo('member')[0]!.message).toContain('UNSTRUCTURED')
    })

    it("a worker task still running at the crash is failed by the watchdog (its slot is free) and reported once", async () => {
      const before = manager()
      const chief = session(before, 'chief')
      const lead = session(before, 'lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team', depth: 1 } })
      const member = session(before, 'member', { parent: lead, team: ['field-research', 'ecologist'], delegation: { depth: 2 } })
      workerTask(before, member, '', { updatedAt: Date.now() - 10 * 60_000 })
      await flushAll(before)

      const after = await restart()
      expect((after as any).workers.countRunningWorkerTasks('ws-test', 'field-research', 'ecologist')).toBe(1)
      ;(after as any).checkStalledDelegations()
      await settle()
      expect((after as any).workers.countRunningWorkerTasks('ws-test', 'field-research', 'ecologist')).toBe(0)
      expect(get(after, 'worker-task').delegation!.status).toBe('failed')
      expect(reportsTo('member')).toHaveLength(1)
      expect(reportsTo('member')[0]!.message).toContain('FAILED')
    })
  })

  describe('user stop', () => {
    it('holds across a restart: a late report is recorded without a turn until a message is sent; then reports wake it again', async () => {
      const before = manager()
      const chief = session(before, 'chief')
      const lead = session(before, 'lead', { parent: chief, team: ['field-research', 'pi'], delegation: { kind: 'team' } })
      await before.cancelProcessing(chief.id) // Stop on the chief, idle while its team works
      await settle()
      expect(chief.stoppedByUser).toBe(true)
      expect(lead.delegation!.status).toBe('stopped')
      expect(reportsTo('chief')).toHaveLength(0)
      await flushAll(before)

      // Restart: the stop is remembered, and not shown to the renderer
      const after = await restart()
      const reloaded = get(after, 'chief')
      expect(reloaded.stoppedByUser).toBe(true)
      expect(JSON.stringify(after.getSessions().find(x => x.id === 'chief'))).not.toContain('stoppedByUser')

      // A member the user re-messaged delivers late: recorded, no turn
      const late = session(after, 'late', { parent: reloaded, team: ['lab', 'chemist'] })
      ;(after as any).finishDelegation(late, 'delivered', 'late analysis')
      await settle()
      expect(reportsTo('chief')).toHaveLength(0)
      expect((after as any).readDeferredTeamReports(reloaded).some((r: string) => r.includes('late analysis'))).toBe(true)

      // The user sends a message: the stop clears (on disk too), and the held reports go with that turn
      let turnContext = ''
      ;(after as any).getOrCreateAgent = async () => ({
        getModel: () => 'claude-sonnet-4-6',
        setAllSources: () => {},
        getSessionId: () => 'sdk-session',
        forceAbort: () => {},
        chat: async function* (_message: string, _attachments: unknown, options?: { turnContext?: string }) {
          turnContext = options?.turnContext ?? ''
          yield { type: 'complete' }
        },
      })
      await after.sendMessage('chief', 'carry on')
      expect(reloaded.stoppedByUser).toBeUndefined()
      expect(turnContext).toContain('late analysis')
      await flushAll(after)
      expect(get(await restart(), 'chief').stoppedByUser).toBeUndefined()

      // ...and the next report wakes it
      const next = session(after, 'next', { parent: reloaded, team: ['lab', 'chemist'] })
      ;(after as any).finishDelegation(next, 'delivered', 'second analysis')
      await settle()
      expect(reportsTo('chief')).toHaveLength(1)
      expect(reportsTo('chief')[0]!.message).toContain('second analysis')
    })
  })
})
