import { expect, test } from 'bun:test'
import type { SessionMeta } from '@/atoms/sessions'
import {
  buildSessionDrawer, countsAsProjectUnread, findOrchestrator, isOrchestratorMissing, projectNeedsInputMap, projectOfSession, projectUnreadMap,
  orchestratorTitleFor, selectProjectListSessions, canSwitchProvider, providerChoiceChanged, runningDelegationIds, selectProjectSessions, sessionsNeedingInput,
} from '../project-space'

const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', ...extra })
const metaMap = (...ms: SessionMeta[]) => new Map(ms.map(m => [m.id, m]))
const del = (status: 'running' | 'delivered' = 'delivered', updatedAt = 0) =>
  ({ kind: 'team', title: 't', task: 't', status, startedAt: 0, updatedAt }) as SessionMeta['delegation']

const P1 = { id: 'p1', slug: 'alpha' }
const P2 = { id: 'p2', slug: 'beta', mode: 'orchestration' as const, orchestratorSessionId: 'orch' }

test('projectOfSession resolves a project-scoped session to its project; private and unknown do not', () => {
  expect(projectOfSession(mk('a', { projectId: 'p1' }), [P1, P2])).toBe(P1)
  expect(projectOfSession(mk('a', { projectId: 'p1', isPrivate: true }), [P1])).toBeUndefined()
  expect(projectOfSession(mk('a', { projectId: 'gone' }), [P1])).toBeUndefined()
  expect(projectOfSession(mk('a'), [P1])).toBeUndefined()
  expect(projectOfSession(undefined, [P1])).toBeUndefined()
})

test('selectProjectSessions: this project only, no private/hidden/archived, newest first', () => {
  const metas = [
    mk('old', { projectId: 'p1', lastMessageAt: 10 }),
    mk('new', { projectId: 'p1', lastMessageAt: 50 }),
    mk('other', { projectId: 'p2', lastMessageAt: 99 }),
    mk('main', { lastMessageAt: 99 }),
    mk('priv', { projectId: 'p1', isPrivate: true, lastMessageAt: 99 }),
    mk('hid', { projectId: 'p1', hidden: true, lastMessageAt: 99 }),
    mk('arch', { projectId: 'p1', isArchived: true, lastMessageAt: 99 }),
    mk('run', { projectId: 'p1', triggeredBy: { automationName: 'x' }, lastMessageAt: 5 }),
  ]
  expect(selectProjectSessions(metas, 'p1').map(s => s.id)).toEqual(['new', 'old', 'run'])
  expect(selectProjectSessions(metas, 'p1', { includeArchived: true }).map(s => s.id)).toEqual(['arch', 'new', 'old', 'run'])
})

test('findOrchestrator: missing, archived and foreign sessions are treated as absent', () => {
  expect(findOrchestrator(P2, metaMap(mk('orch', { projectId: 'p2' })))?.id).toBe('orch')
  expect(findOrchestrator(P2, metaMap())).toBeUndefined()
  expect(findOrchestrator(P2, metaMap(mk('orch', { projectId: 'p2', isArchived: true })))).toBeUndefined()
  expect(findOrchestrator(P2, metaMap(mk('orch', { projectId: 'p1' })))).toBeUndefined()
  expect(findOrchestrator(P1, metaMap(mk('orch', { projectId: 'p1' })))).toBeUndefined()
})

test('buildSessionDrawer groups team sessions by team and puts the rest under earlier', () => {
  const sessions = [
    mk('orch', { projectId: 'p2', lastMessageAt: 100 }),
    mk('a1', { projectId: 'p2', team: { teamSlug: 'backend', profileId: 'lead' }, lastMessageAt: 20 }),
    mk('a2', { projectId: 'p2', team: { teamSlug: 'backend', profileId: 'dev' }, lastMessageAt: 40 }),
    mk('b1', { projectId: 'p2', team: { teamSlug: 'design', profileId: 'lead' }, lastMessageAt: 90 }),
    mk('e1', { projectId: 'p2', lastMessageAt: 1 }),
    mk('e2', { projectId: 'p2', lastMessageAt: 2 }),
  ]
  const d = buildSessionDrawer(sessions, 'orch')
  expect(d.teams.map(t => [t.teamSlug, t.sessions.map(s => s.id)])).toEqual([['design', ['b1']], ['backend', ['a2', 'a1']]])
  expect(d.earlier.map(s => s.id)).toEqual(['e2', 'e1'])
})

test('unread: standard projects count everything; orchestration projects skip delegations under a parent in the project', () => {
  const orch = mk('orch', { projectId: 'p2' })
  const child = mk('c', { projectId: 'p2', parentSessionId: 'orch', delegation: del(), hasUnread: true })
  const orphanDelegation = mk('d', { projectId: 'p2', parentSessionId: 'elsewhere', delegation: del(), hasUnread: true })
  const map = metaMap(orch, child, orphanDelegation)
  expect(countsAsProjectUnread(child, P2, map)).toBe(false)
  expect(countsAsProjectUnread(orphanDelegation, P2, map)).toBe(true)
  expect(countsAsProjectUnread(child, P1, map)).toBe(true)
  expect(countsAsProjectUnread({ ...child, isArchived: true }, P1, map)).toBe(false)

  const std = mk('s', { projectId: 'p1', hasUnread: true })
  const meta2 = metaMap(orch, child, std)
  const u = projectUnreadMap([orch, child, std], [P1, P2], meta2)
  expect(u.get('p1')).toBe(true)
  expect(u.get('p2')).toBeUndefined()
  // an unread orchestrator does count
  expect(projectUnreadMap([{ ...orch, hasUnread: true }], [P2], meta2).get('p2')).toBe(true)
})

test('orchestration: a child the orchestrator spawned without a delegation does not light the dot (live regression)', () => {
  // Shape of the live stuck dot: spawn_session child, parentSessionId = orchestrator, no delegation/team, hasUnread.
  const orch = mk('orch', { projectId: 'p2', hasUnread: false })
  const spawned = mk('kid', { projectId: 'p2', parentSessionId: 'orch', hasUnread: true })
  const grandchild = mk('gk', { projectId: 'p2', parentSessionId: 'kid', hasUnread: true })
  const orphan = mk('orp', { projectId: 'p2', parentSessionId: 'elsewhere', hasUnread: true })
  const userOwn = mk('own', { projectId: 'p2', hasUnread: true })
  const map = metaMap(orch, spawned, grandchild, orphan, userOwn)
  expect(countsAsProjectUnread(spawned, P2, map)).toBe(false)
  expect(countsAsProjectUnread(grandchild, P2, map)).toBe(false)
  expect(countsAsProjectUnread(orphan, P2, map)).toBe(true)
  expect(countsAsProjectUnread(userOwn, P2, map)).toBe(true)
  // standard projects keep counting every unread session
  expect(countsAsProjectUnread({ ...spawned, projectId: 'p1' }, P1, metaMap(mk('orch', { projectId: 'p1' }), { ...spawned, projectId: 'p1' }))).toBe(true)
  // only background children unread: no dot; reading the orchestrator is then enough; unread orchestrator lights it
  expect(projectUnreadMap([orch, spawned, grandchild], [P2], map).get('p2')).toBeUndefined()
  expect(projectUnreadMap([{ ...orch, hasUnread: true }, spawned], [P2], map).get('p2')).toBe(true)
  // a parent in another project does not mute
  const crossParent = mk('x', { projectId: 'p2', parentSessionId: 'main', hasUnread: true })
  expect(countsAsProjectUnread(crossParent, P2, metaMap(mk('main', { projectId: 'p1' }), crossParent))).toBe(true)
})

test('private sessions never reach the drawer, the unread dot or the needs-input surfaces, even with Private unlocked', () => {
  const priv = mk('priv', {
    projectId: 'p2', isPrivate: true, hasUnread: true, parentSessionId: 'orch', team: { teamSlug: 'backend', profileId: 'dev' },
    delegation: del('running', 5), lastMessageAt: 99,
  })
  const orch = mk('orch', { projectId: 'p2' })
  const map = metaMap(orch, priv)
  const d = buildSessionDrawer([orch, priv], 'orch')
  expect(d.teams).toEqual([])
  expect(d.earlier).toEqual([])
  expect(d.archived).toEqual([])
  expect(projectUnreadMap([orch, priv], [P2], map).get('p2')).toBeUndefined()
  expect(sessionsNeedingInput([orch, priv], 'p2', () => true).map(s => s.id)).toEqual(['orch'])
  expect(projectNeedsInputMap([priv], [P2], () => true).get('p2')).toBeUndefined()
})

test('drawer: archived sessions get their own group', () => {
  const d = buildSessionDrawer([mk('a', { projectId: 'p1', isArchived: true, lastMessageAt: 3 }), mk('b', { projectId: 'p1', lastMessageAt: 1 })], undefined)
  expect(d.archived.map(s => s.id)).toEqual(['a'])
  expect(d.earlier.map(s => s.id)).toEqual(['b'])
})

test('needs-input: a hidden-from-lists team session waiting on a prompt is surfaced; archived and other projects are not', () => {
  const wait = mk('w', { projectId: 'p2', parentSessionId: 'orch', delegation: del('running'), team: { teamSlug: 'backend', profileId: 'dev' }, lastMessageAt: 9 })
  const other = mk('o', { projectId: 'p1' })
  const old = mk('old', { projectId: 'p2', isArchived: true })
  const pending = (id: string) => id === 'w' || id === 'o' || id === 'old'
  expect(sessionsNeedingInput([wait, other, old], 'p2', pending).map(s => s.id)).toEqual(['w'])
  const m = projectNeedsInputMap([wait, other, old], [P1, P2], pending)
  expect(m.get('p2')).toBe(true)
  expect(m.get('p1')).toBe(true)
  expect(projectNeedsInputMap([old], [P2], pending).get('p2')).toBeUndefined()
})

// ── Orchestrator command centre: derived title, lists and the lossless mode switch ──

const ACME = { id: 'p-acme', slug: 'acme', name: 'Acme Website', mode: 'orchestration' as const, orchestratorSessionId: 'orch' }
const acmeSessions = () => [
  mk('orch', { projectId: 'p-acme', name: 'plan the launch please', lastMessageAt: 5 }),
  mk('team-1', { projectId: 'p-acme', parentSessionId: 'orch', delegation: del('running', 4), lastMessageAt: 4 }),
  mk('chat-1', { projectId: 'p-acme', name: 'Earlier chat', lastMessageAt: 3 }),
  mk('chat-old', { projectId: 'p-acme', name: 'Archived chat', isArchived: true, lastMessageAt: 1 }),
  mk('priv', { projectId: 'p-acme', isPrivate: true, lastMessageAt: 9 }),
]

test('orchestratorTitleFor: "<Project> · Orchestrator" for the orchestrator in orchestration mode, whatever its stored name', () => {
  expect(orchestratorTitleFor([ACME], { id: 'orch', projectId: 'p-acme' })).toBe('Acme Website · Orchestrator')
  // not the orchestrator, another project, no project: a normal session title
  expect(orchestratorTitleFor([ACME], { id: 'chat-1', projectId: 'p-acme' })).toBeUndefined()
  expect(orchestratorTitleFor([ACME], { id: 'orch', projectId: 'elsewhere' })).toBeUndefined()
  expect(orchestratorTitleFor([ACME], { id: 'orch' })).toBeUndefined()
  expect(orchestratorTitleFor([ACME], undefined)).toBeUndefined()
})

test('orchestratorTitleFor: follows a project rename without any session change', () => {
  expect(orchestratorTitleFor([{ ...ACME, name: 'Acme Web' }], { id: 'orch', projectId: 'p-acme' })).toBe('Acme Web · Orchestrator')
})

test('orchestratorTitleFor: standard mode leaves the orchestrator a normal, renamable session', () => {
  expect(orchestratorTitleFor([{ ...ACME, mode: 'standard' }], { id: 'orch', projectId: 'p-acme' })).toBeUndefined()
})

test('selectProjectListSessions: standard mode lists every project session, orchestration only the orchestrator', () => {
  const metas = acmeSessions()
  expect(selectProjectListSessions(metas, { ...ACME, mode: 'standard' }, false).map(s => s.id)).toEqual(['orch', 'team-1', 'chat-1'])
  expect(selectProjectListSessions(metas, { ...ACME, mode: 'standard' }, true).map(s => s.id)).toEqual(['chat-old'])
  expect(selectProjectListSessions(metas, ACME, false).map(s => s.id)).toEqual(['orch'])
})

test('mode switch is lossless: standard -> orchestration -> standard shows the same sessions and the same orchestrator', () => {
  const metas = acmeSessions()
  const byId = new Map(metas.map(m => [m.id, m]))
  const standard = { ...ACME, mode: 'standard' as const } // the server keeps orchestratorSessionId when leaving orchestration
  const modes = [standard, ACME, standard]
  const lists = modes.map(p => selectProjectListSessions(metas, p, false).map(s => s.id))
  expect(lists[0]).toEqual(lists[2])
  // the orchestrator is the same session in every mode, never archived, renamed or recreated
  for (const p of [ACME]) expect(findOrchestrator(p, byId)?.id).toBe('orch')
  expect(findOrchestrator(standard, byId)?.id).toBe('orch')
  expect(byId.get('orch')?.name).toBe('plan the launch please')
  expect(byId.get('orch')?.isArchived).toBeUndefined()
  // chrome: locked title only in orchestration mode
  expect(modes.map(p => orchestratorTitleFor([p], { id: 'orch', projectId: 'p-acme' }))).toEqual([undefined, 'Acme Website · Orchestrator', undefined])
  // private sessions are in no mode's list (S9)
  for (const l of lists) expect(l).not.toContain('priv')
})

test('isOrchestratorMissing: only an orchestrator id that is not loaded at all counts as lost', () => {
  const lost = { orchestratorSessionId: 'orch' }
  expect(isOrchestratorMissing(lost, metaMap())).toBe(true)
  expect(isOrchestratorMissing(lost, metaMap(mk('other', { projectId: 'p2' })))).toBe(true)
  // Loaded: live, archived, hidden — all still exist, so the server must not replace them
  expect(isOrchestratorMissing(lost, metaMap(mk('orch', { projectId: 'p2' })))).toBe(false)
  expect(isOrchestratorMissing(lost, metaMap(mk('orch', { projectId: 'p2', isArchived: true })))).toBe(false)
  expect(isOrchestratorMissing(lost, metaMap(mk('orch', { projectId: 'p2', hidden: true })))).toBe(false)
  // No orchestrator was ever set: the plain "No orchestrator" empty state, not a loss
  expect(isOrchestratorMissing({}, metaMap())).toBe(false)
  expect(isOrchestratorMissing({ orchestratorSessionId: undefined }, metaMap())).toBe(false)
})

test('runningDelegationIds lists only running delegations of that project', () => {
  const metas = [
    mk('a', { projectId: 'p2', delegation: del('running') }),
    mk('b', { projectId: 'p2', delegation: del('delivered') }),
    mk('c', { projectId: 'p1', delegation: del('running') }),
    mk('d', { projectId: 'p2' }),
  ]
  expect(runningDelegationIds(metas, 'p2')).toEqual(['a'])
  expect(runningDelegationIds(metas, 'gone')).toEqual([])
})

test('canSwitchProvider: orchestration project with a loadable orchestrator only', () => {
  const orch = mk('orch', { projectId: 'p2' })
  expect(canSwitchProvider(P2, metaMap(orch))).toBe(true)
  expect(canSwitchProvider(P2, metaMap())).toBe(false) // lost orchestrator
  expect(canSwitchProvider(P2, metaMap(mk('orch', { projectId: 'p2', isArchived: true })))).toBe(false)
  expect(canSwitchProvider({ ...P2, mode: 'standard' }, metaMap(orch))).toBe(false)
  expect(canSwitchProvider(P1, metaMap(orch))).toBe(false)
})

test('providerChoiceChanged: confirm needs a complete choice that differs from the current one', () => {
  const cur = { llmConnection: 'a', model: 'm1', thinkingLevel: 'medium' }
  expect(providerChoiceChanged(cur, { ...cur })).toBe(false)
  expect(providerChoiceChanged(cur, { ...cur, llmConnection: 'b' })).toBe(true)
  expect(providerChoiceChanged(cur, { ...cur, model: 'm2' })).toBe(true)
  expect(providerChoiceChanged(cur, { ...cur, thinkingLevel: 'high' })).toBe(true)
  expect(providerChoiceChanged(cur, { ...cur, model: '' })).toBe(false)
  expect(providerChoiceChanged(cur, { llmConnection: '', model: '', thinkingLevel: '' })).toBe(false)
})
