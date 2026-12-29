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

describe('delegation state across a restart (#23)', () => {
  let tmpRoot: string
  let admitted: Array<{ sessionId: string; message: string }>
  let managers: SessionManager[]
  let seq = 0

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-delegation-restart-'))
    admitted = []
    managers = []
  })

  afterEach(async () => {
    for (const sm of managers) await sm.flushAllSessions()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  const workspace = () => ({ id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: 1 })

  /** A SessionManager that persists for real; reports are captured instead of started. */
  function manager(): SessionManager {
    const sm = new SessionManager()
    managers.push(sm)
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
  const turnEnded = (sm: SessionManager, sessionId: string, finalText: string) =>
    (sm as any).onDelegatedTurnEnded({ sessionId, workspaceId: 'ws-test', reason: 'complete', finalText, fromUser: true })

  it('independent probe: older deferred report and newer pending outcome', async () => {
    const before = manager()
    const parent = session(before, 'probe-parent')
    parent.isArchived = true
    const child = session(before, 'probe-child', { parent, team: ['field-research', 'ecologist'] })
    turnEnded(before, child.id, 'FIRST-OUTCOME')
    await (before as any).reportChains.get(child.id)
    expect((before as any).readDeferredTeamReports(parent).join('\n')).toContain('FIRST-OUTCOME')
    const firstId = child.delegation!.reportId
    ;(before as any).getOrCreateAgent = async () => ({
      getModel: () => 'fixture-model', setAllSources: () => {}, getSessionId: () => 'fixture', forceAbort: () => {},
      chat: async function* () { yield { type: 'complete' } },
    })
    await before.sendMessage(child.id, 'do more work')
    expect(child.delegation!.status).toBe('running')
    ;(before as any).deliverReport = async (c: Managed) => { await (before as any).flushSession(c.id) }
    turnEnded(before, child.id, 'SECOND-OUTCOME')
    expect(child.delegation!.reportId).not.toBe(firstId)
    expect(child.delegation!.reportPending).toBe(true)
    await flushAll(before)
    const after = await restart()
    expect(get(after, child.id).delegation!.reportPending).toBe(true)
    await (after as any).resendPendingReports()
    const held = (after as any).readDeferredTeamReports(get(after, parent.id)).join('\n')
    expect(held).toContain('FIRST-OUTCOME')
    expect(held).toContain('SECOND-OUTCOME')
    expect(get(after, child.id).delegation!.reportPending).toBeUndefined()
  })

  it('deduplicates the same completion after restart, including a redacted receipt', async () => {
    const before = manager()
    const parent = session(before, 'parent')
    parent.isArchived = true
    const child = session(before, 'child', { parent, team: ['field-research', 'ecologist'] })
    turnEnded(before, child.id, 'PRIVATE-BODY')
    await (before as any).reportChains.get(child.id)
    expect(child.delegation!.reportId).toBeTruthy()
    child.isPrivate = true
    ;(before as any).redactDeferredTeamReports(parent)
    child.delegation = { ...child.delegation!, reportPending: true }
    ;(before as any).persistSession(child)
    await flushAll(before)
    const after = await restart()
    await (after as any).resendPendingReports()
    const held = (after as any).readDeferredTeamReports(get(after, parent.id)) as string[]
    expect(held).toHaveLength(1)
    expect(held[0]).not.toContain('PRIVATE-BODY')
    expect(get(after, child.id).delegation!.reportPending).toBeUndefined()
  })

  it('reads and deduplicates a legacy pending report and preserves legacy ordering', async () => {
    const before = manager()
    const parent = session(before, 'parent')
    parent.isArchived = true
    const child = session(before, 'child', { parent, team: ['field-research', 'ecologist'] })
    const legacy = '[Team update — delivered] A finished its task (session child).\nLEGACY'
    ;(before as any).writeDeferredTeamReports(parent, ['first', legacy, 'last'])
    child.delegation = { ...child.delegation!, status: 'delivered', reportPending: true, reportId: undefined }
    ;(before as any).persistSession(child)
    await flushAll(before)
    const after = await restart()
    await (after as any).resendPendingReports()
    expect((after as any).readDeferredTeamReports(get(after, parent.id))).toEqual(['first', legacy, 'last'])
    expect(get(after, child.id).delegation!.reportPending).toBeUndefined()
  })

  it('does not clear a newer completion while an older recovery is awaiting hydration', async () => {
    const sm = manager()
    const parent = session(sm, 'parent')
    const child = session(sm, 'child', { parent })
    child.delegation = { ...child.delegation!, status: 'delivered', reportPending: true, reportId: 'old-completion', updatedAt: 1 }
    let release!: () => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    ;(sm as any).parentHasReport = async () => { entered(); await new Promise<void>(resolve => { release = resolve }); return true }
    const recovery = (sm as any).deliverReportNow(child)
    await started
    child.delegation = { ...child.delegation!, status: 'running', updatedAt: 2 }
    ;(sm as any).deliverReport = async () => {}
    ;(sm as any).finishDelegation(child, 'delivered', 'new outcome')
    const newId = child.delegation!.reportId
    expect(newId).not.toBe('old-completion')
    release()
    await recovery
    expect(child.delegation).toMatchObject({ reportPending: true, reportId: newId })
  })

  it('matches admitted cards by completion identity even with misleading timestamps', async () => {
    const sm = manager()
    const parent = session(sm, 'parent')
    const child = session(sm, 'child', { parent })
    child.delegation = { ...child.delegation!, status: 'delivered', reportPending: true, reportId: 'new-id', updatedAt: 10 }
    parent.messages.push({ id: 'old', role: 'user', content: '[Team update — delivered] (session child)', timestamp: 100, teamReport: { fromSessionId: 'child', reportId: 'old-id', profileName: '', role: '', teamName: '', outcome: 'delivered' } } as never)
    expect(await (sm as any).parentHasReport(parent, child)).toBe(false)
    parent.messages.push({ id: 'new', role: 'user', content: 'report', timestamp: 1, teamReport: { fromSessionId: 'child', reportId: 'new-id', profileName: '', role: '', teamName: '', outcome: 'delivered' } } as never)
    expect(await (sm as any).parentHasReport(parent, child)).toBe(true)
  })

  it('keeps the newest twenty bodies and their matching receipts in order', async () => {
    const sm = manager()
    const parent = session(sm, 'parent')
    for (let i = 0; i < 22; i++) {
      const child = session(sm, `child-${i}`, { parent })
      turnEnded(sm, child.id, `RESULT-${i}`)
      parent.isArchived = true
      await (sm as any).reportChains.get(child.id)
    }
    const reports = (sm as any).readDeferredTeamReports(parent) as string[]
    expect(reports).toHaveLength(20)
    expect(reports[0]).toContain('RESULT-2')
    expect(reports[19]).toContain('RESULT-21')
    expect(parent.deferredTeamReceipts?.map(r => r?.childId)).toEqual(Array.from({ length: 20 }, (_, i) => `child-${i + 2}`))
    const olderReader = JSON.parse(readFileSync((sm as any).deferredTeamReportsPath(parent), 'utf8')).filter((entry: unknown) => typeof entry === 'string')
    expect(olderReader).toEqual(reports)
  })
})
