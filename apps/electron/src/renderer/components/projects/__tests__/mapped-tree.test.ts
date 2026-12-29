import { describe, expect, test } from 'bun:test'
import { MAPPED_VIEW_TEAM_IDLE_HIDE_MS } from '@craft-agent/shared/projects/types'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { buildStripModel } from '../orchestrator-console'
import { rollupCost } from '@craft-agent/shared/teams/cost'
import { buildDelegationRows, indexDelegations } from '../../teams/chat/team-chat-helpers'
import { mappedMemberId } from '../mapped-layout'
import {
  ASSIGNMENT_KEY_SEPARATOR, buildMappedTree, compareTeamNodes, costDisplay, filterInactiveTeams, isBranchActive, mappedActivityRows, MAX_RUNNING_WORKER_NODES, oneLine,
  snapshotStates, stateChanges, summarizeWorkers, visibleWorkers, type MappedMemberNode, type MappedTeamNode,
} from '../mapped-tree'

const H = 60 * 60 * 1000
const NOW = 1_000 * H

const team = (slug: string, name: string, profiles: string[]): AgentTeam => ({
  slug, name, lead: profiles[0],
  profiles: profiles.map(id => ({ id, name: id[0]!.toUpperCase() + id.slice(1), role: `${id} role` })),
} as unknown as AgentTeam)
const TEAMS = [team('backend', 'Backend', ['lead', 'dev']), team('design', 'Design', ['lead', 'ux'])]

const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', projectId: 'p', ...extra })
const del = (kind: SessionDelegation['kind'], status: SessionDelegation['status'], startedAt: number, extra: Partial<SessionDelegation> = {}): SessionDelegation =>
  ({ kind, status, title: `task ${startedAt}`, task: 'do it', startedAt, updatedAt: startedAt, ...extra })
const ORCH = mk('orch', { name: 'Orchestrator' })
const lead = (id: string, slug: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: 'orch', team: { teamSlug: slug, profileId: 'lead' }, delegation: del('team', status, at), lastMessageAt: at, ...extra })
const member = (id: string, parent: string, slug: string, profile: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: parent, team: { teamSlug: slug, profileId: profile }, delegation: del('member', status, at), lastMessageAt: at, ...extra })

const build = (sessions: SessionMeta[], hasPendingPrompt?: (id: string) => boolean) =>
  buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: TEAMS, hasPendingPrompt })

const running = (id: string, slug: string, at: number, extra: Partial<SessionMeta> = {}) =>
  lead(id, slug, 'running', at, { isProcessing: true, ...extra })
const titled = (status: SessionDelegation['status'], at: number, title: string, extra: Partial<SessionDelegation> = {}) =>
  ({ delegation: del('team', status, at, { title, ...extra }) })

test('pre-indexed tree matches the full scan, including private and nested sessions', () => {
  const sessions = [lead('a', 'backend', 'running', 1), member('b', 'a', 'backend', 'dev', 'running', 2),
    lead('private', 'design', 'running', 3, { isPrivate: true }), member('nested', 'private', 'design', 'ux', 'running', 4)]
  expect(buildMappedTree({ orchestrator: ORCH, sessions: [], delegationIndex: indexDelegations(sessions), teams: TEAMS }))
    .toEqual(build(sessions))
})

test('orchestrator → assignment nodes (one per lead session) → members (by profile id), names from the team config', () => {
  const tree = build([
    lead('b1', 'backend', 'running', NOW - 1 * H, { isProcessing: true }),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    lead('d1', 'design', 'delivered', NOW - 3 * H),
  ])
  expect(tree.teams.map(t => [t.key, t.teamSlug, t.name, t.state])).toEqual([
    ['backend#b1', 'backend', 'Backend', 'working'],
    ['design#d1', 'design', 'Design', 'idle'],
  ])
  const be = tree.teams[0]!
  expect(be.members.map(m => [m.key, m.name, m.role, m.state])).toEqual([['dev', 'Dev', 'dev role', 'working']])
  expect(be.latestSessionId).toBe('b1')
  expect(be.currentTask).toBe(`task ${NOW - 1 * H}`)
  expect(tree.orchestrator).toMatchObject({ sessionId: 'orch', teamsWorking: 1, failed: 0 })
})

test('a team used again is one node per assignment: nothing folds, each keeps its own task and session', () => {
  const tree = build([
    lead('a', 'backend', 'delivered', NOW - 50 * H, titled('delivered', NOW - 50 * H, 'Task A')),
    lead('b', 'backend', 'delivered', NOW - 40 * H, titled('delivered', NOW - 40 * H, 'Task B')),
    lead('c', 'backend', 'delivered', NOW - 30 * H, titled('delivered', NOW - 30 * H, 'Task C')),
    lead('d', 'backend', 'delivered', NOW - 20 * H, titled('delivered', NOW - 20 * H, 'Task D')),
    running('e', 'backend', NOW - 1 * H, titled('running', NOW - 1 * H, 'Task E')),
  ])
  expect(tree.teams).toHaveLength(5)
  const byKey = new Map(tree.teams.map(t => [t.key, t]))
  expect([...byKey.keys()].sort()).toEqual(['backend#a', 'backend#b', 'backend#c', 'backend#d', 'backend#e'])
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    const n = byKey.get(`backend#${id}`)!
    expect([n.latestSessionId, n.currentTask, n.recent, n.moreTasks]).toEqual([id, `Task ${id.toUpperCase()}`, [], 0])
  }
})

test('four concurrent assignments survive a large project and late metadata arrival', () => {
  const unrelated = Array.from({ length: 750 }, (_, i) => mk(`other-${i}`))
  const assignments = ['a', 'b', 'c', 'd'].map((id, i) =>
    lead(id, 'backend', i === 3 ? 'delivered' : 'running', NOW - i * 1000))
  const members = ['a', 'a', 'b', 'c', 'd'].map((parent, i) =>
    member(`member-${i}`, parent, 'backend', `profile-${i}`, 'running', NOW - i * 1000))
  const initial = build([...unrelated, assignments[0]!])
  expect(initial.teams).toHaveLength(1)
  const tree = build([...unrelated, ...assignments, ...members])
  const visible = filterInactiveTeams(tree, NOW).visible
  expect(visible.map(t => t.key).sort()).toEqual(['backend#a', 'backend#b', 'backend#c', 'backend#d'])
  expect(visible.flatMap(t => t.members)).toHaveLength(5)
  expect(visible.flatMap(t => t.members).every(m => m.workers.length === 0)).toBe(true)
  expect(visible.map(t => t.assignment?.total)).toEqual([4, 4, 4, 4])
})

test('states: failed shows the reason, needs-review and needs-input are distinct, stopped is not idle', () => {
  const tree = build([
    lead('f', 'backend', 'failed', NOW - 2 * H, { delegation: del('team', 'failed', NOW - 2 * H, { summary: 'build broke' }) }),
    lead('r', 'design', 'delivered', NOW - 2 * H, { sessionStatus: 'needs-review' }),
  ])
  const be = tree.teams.find(t => t.key === 'backend#f')!
  expect([be.state, be.currentTask]).toEqual(['failed', 'build broke'])
  const design = tree.teams.find(t => t.key === 'design#r')!
  expect([design.state, design.outcome]).toEqual(['needs-review', undefined])
  expect(build([lead('s', 'backend', 'stopped', NOW)]).teams[0]!.state).toBe('stopped')

  const blocked = build([lead('x', 'backend', 'running', NOW, { isProcessing: true })], id => id === 'x')
  expect(blocked.teams[0]!.state).toBe('needs-input')
  expect(blocked.orchestrator.needsInput).toBe(1)
})

test('a delivered assignment reads as delivered and keeps its task; failed, review and stopped keep their real state', () => {
  const tree = build([
    lead('ok', 'backend', 'delivered', NOW - 2 * H, titled('delivered', NOW - 2 * H, 'Ship the API')),
    lead('s', 'backend', 'stopped', NOW - 3 * H, titled('stopped', NOW - 3 * H, 'Half done')),
    lead('f', 'design', 'failed', NOW - 4 * H, titled('failed', NOW - 4 * H, 'Redo logo', { summary: 'no assets' })),
    lead('r', 'design', 'delivered', NOW - 5 * H, { sessionStatus: 'needs-review', ...titled('delivered', NOW - 5 * H, 'Review me') }),
    lead('w', 'ops', 'delivered', NOW - 6 * H, titled('delivered', NOW - 6 * H, 'Deploy')),
    member('wm', 'w', 'ops', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  const n = (k: string) => tree.teams.find(t => t.key === k)!
  expect([n('backend#ok').state, n('backend#ok').outcome, n('backend#ok').currentTask]).toEqual(['idle', 'delivered', 'Ship the API'])
  expect([n('backend#s').state, n('backend#s').outcome, n('backend#s').currentTask]).toEqual(['stopped', undefined, 'Half done'])
  expect([n('design#f').state, n('design#f').outcome, n('design#f').currentTask]).toEqual(['failed', undefined, 'no assets'])
  expect([n('design#r').state, n('design#r').outcome, n('design#r').currentTask]).toEqual(['needs-review', undefined, 'Review me'])
  // a member still running lifts the node: it is working, not "delivered"
  expect([n('ops#w').state, n('ops#w').outcome]).toEqual(['working', undefined])
})

test('a member waiting on a prompt lifts its assignment; direct member delegations make a lead-less team node', () => {
  const tree = build([
    lead('b1', 'backend', 'running', NOW, { isProcessing: true }),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW, { isProcessing: true }),
    member('dm', 'orch', 'design', 'ux', 'delivered', NOW - 2 * H),
  ], id => id === 'b1m')
  expect(tree.teams.find(t => t.key === 'backend#b1')!.state).toBe('needs-input')
  const design = tree.teams.find(t => t.key === 'design')!
  expect(design.members.map(m => m.key)).toEqual(['ux'])
  expect(design.latestSessionId).toBe('dm')
  expect(design.outcome).toBeUndefined()
})

test('members sit under the lead that started them; one started by someone else joins the lead-less node', () => {
  const tree = build([
    running('b1', 'backend', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H),
    lead('b0', 'backend', 'delivered', NOW - 9 * H),
    member('m1', 'b1', 'backend', 'dev', 'running', NOW - 3 * H, { isProcessing: true }),
    member('m2', 'b2', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    member('m0', 'b0', 'backend', 'dev', 'delivered', NOW - 9 * H),
    member('mx', 'orch', 'backend', 'lead', 'delivered', NOW - 2 * H),
  ])
  const n = (k: string) => tree.teams.find(t => t.key === k)!
  const sessionsOf = (node: MappedTeamNode) => Object.fromEntries(node.members.map(m => [m.key, [m.latestSessionId, m.recent.map(r => r.sessionId)]]))
  expect(sessionsOf(n('backend#b1'))).toEqual({ dev: ['m1', []] })
  expect(sessionsOf(n('backend#b2'))).toEqual({ dev: ['m2', []] })
  expect(sessionsOf(n('backend#b0'))).toEqual({ dev: ['m0', ['m0']] })
  expect(sessionsOf(n('backend'))).toEqual({ lead: ['mx', ['mx']] })
  expect(n('backend#b2').running).toBe(true)
  expect(n('backend').running).toBe(false)
})

test('direct member delegations without a lead session share one node per team, also the unassigned ones', () => {
  const tree = build([
    member('dm1', 'orch', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
    member('dm2', 'orch', 'backend', 'lead', 'running', NOW - 1 * H, { isProcessing: true }),
    member('u1', 'orch', '', 'x', 'running', NOW - 1 * H, { isProcessing: true, team: undefined }),
    member('u2', 'orch', '', 'y', 'running', NOW - 1 * H, { isProcessing: true, team: undefined }),
  ])
  expect(tree.teams.map(t => t.key).sort()).toEqual(['', 'backend'])
  expect(tree.teams.find(t => t.key === 'backend')!.members).toHaveLength(2)
  expect(tree.teams.find(t => t.key === '')!.unassigned).toBe(true)
  expect(tree.teams.every(t => t.startedAt > 0 && Number.isFinite(t.startedAt))).toBe(true)
})

test('unassigned leads are per-lead nodes keyed by the bare lead id after the separator', () => {
  const noTeam = (id: string, at: number) => mk(id, { parentSessionId: 'orch', delegation: del('team', 'delivered', at), lastMessageAt: at })
  const tree = build([noTeam('u1', NOW - 3 * H), noTeam('u2', NOW - 2 * H)])
  expect(tree.teams.map(t => [t.key, t.teamSlug, t.unassigned]).sort()).toEqual([['#u1', '', true], ['#u2', '', true]])
})

test('S9: private, hidden, archived and foreign-project sessions never appear (even when their parent link is intact)', () => {
  const tree = build([
    lead('ok', 'backend', 'delivered', NOW - H),
    lead('priv', 'design', 'running', NOW, { isPrivate: true, isProcessing: true }),
    member('privChild', 'priv', 'design', 'ux', 'running', NOW),
    lead('hid', 'design', 'running', NOW, { hidden: true }),
    lead('arch', 'design', 'delivered', NOW, { isArchived: true }),
    lead('other', 'design', 'delivered', NOW, { projectId: 'other' }),
  ])
  expect(tree.teams.map(t => t.key)).toEqual(['backend#ok'])
  expect(JSON.stringify(tree)).not.toContain('priv')
  expect(tree.orchestrator.teamsWorking).toBe(0)
})

test('child-authored text stays data: markup is kept literally, newlines collapse, long text is cut', () => {
  const evil = '<img src=x onerror=alert(1)>\n\n**bold** [x](javascript:alert(1))'
  const t = build([lead('e', 'backend', 'running', NOW, { isProcessing: true, delegation: del('team', 'running', NOW, { title: evil }) })]).teams[0]!
  expect(t.currentTask).toBe('<img src=x onerror=alert(1)> **bold** [x](javascript:alert(1))')
  expect(oneLine('a'.repeat(200))).toHaveLength(80)
  expect(oneLine('a'.repeat(200)).endsWith('…')).toBe(true)
  expect(oneLine('short  text')).toBe('short text')
})

// ── The 24h rule, per assignment ─────────────────────────────────────────────

test('24h rule: hides an assignment idle >24h, keeps recent ones and the boundary', () => {
  const tree = build([lead('old', 'backend', 'delivered', NOW - 25 * H), lead('new', 'design', 'delivered', NOW - 23 * H)])
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => t.key)).toEqual(['design#new'])
  expect(hidden.map(t => t.key)).toEqual(['backend#old'])
  const edge = build([lead('e', 'backend', 'delivered', NOW - MAPPED_VIEW_TEAM_IDLE_HIDE_MS)])
  expect(filterInactiveTeams(edge, NOW).visible).toHaveLength(1) // exactly 24h is not "longer than"
})

test('24h rule is per assignment: an old delivered node hides while a newer one of the same team stays', () => {
  const tree = build([lead('old', 'backend', 'delivered', NOW - 30 * H), lead('new', 'backend', 'delivered', NOW - 2 * H)])
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => t.key)).toEqual(['backend#new'])
  expect(hidden.map(t => t.key)).toEqual(['backend#old'])
  // a node's own members count towards its own activity only
  const withMember = build([
    lead('a', 'backend', 'delivered', NOW - 30 * H), lead('b', 'backend', 'delivered', NOW - 30 * H),
    member('mb', 'b', 'backend', 'dev', 'delivered', NOW - 3 * H),
  ])
  const split = filterInactiveTeams(withMember, NOW)
  expect([split.visible.map(t => t.key), split.hidden.map(t => t.key)]).toEqual([['backend#b'], ['backend#a']])
})

test('24h rule: running work, failures, reviews and blocked prompts are never hidden, however old', () => {
  const sessions = [
    lead('run', 'backend', 'running', NOW - 30 * H, { isProcessing: true }),
    lead('fail', 'design', 'failed', NOW - 30 * H),
  ]
  expect(filterInactiveTeams(build(sessions), NOW).hidden).toEqual([])
  const review = build([lead('r', 'backend', 'delivered', NOW - 30 * H, { sessionStatus: 'needs-review' })])
  expect(filterInactiveTeams(review, NOW).hidden).toEqual([])
  const input = build([lead('i', 'backend', 'delivered', NOW - 30 * H)], id => id === 'i')
  expect(filterInactiveTeams(input, NOW).hidden).toEqual([])
  // a failed node is its own node: a later successful one beside it doesn't hide it
  const failedBeside = build([lead('f', 'backend', 'failed', NOW - 40 * H), lead('ok', 'backend', 'delivered', NOW - 30 * H)])
  const split = filterInactiveTeams(failedBeside, NOW)
  expect([split.visible.map(t => t.key), split.hidden.map(t => t.key)]).toEqual([['backend#f'], ['backend#ok']])
  // an unresolved member failure keeps its assignment
  const memberFail = build([lead('l', 'backend', 'delivered', NOW - 30 * H), member('m', 'l', 'backend', 'dev', 'failed', NOW - 30 * H)])
  expect(filterInactiveTeams(memberFail, NOW).hidden).toEqual([])
})

test('24h rule: a reused team gets a new node; the old one ages out on its own, nothing folds back', () => {
  const before = build([lead('old', 'backend', 'delivered', NOW - 30 * H)])
  expect(filterInactiveTeams(before, NOW).hidden.map(t => t.key)).toEqual(['backend#old'])
  const after = build([lead('old', 'backend', 'delivered', NOW - 30 * H), running('new', 'backend', NOW - 60_000)])
  const { visible, hidden } = filterInactiveTeams(after, NOW)
  expect(hidden.map(t => t.key)).toEqual(['backend#old'])
  expect(visible.map(t => [t.key, t.latestSessionId, t.recent])).toEqual([['backend#new', 'new', []]])
})

test('no delegations: orchestrator alone', () => {
  const tree = build([])
  expect(tree.teams).toEqual([])
  expect(tree.orchestrator.state).toBe('idle')
})

// ── Badge numbering ──────────────────────────────────────────────────────────

test('badge n/N: start order, oldest = 1, only when the team has two or more visible nodes', () => {
  const tree = build([
    lead('c', 'backend', 'delivered', NOW - 1 * H), running('a', 'backend', NOW - 3 * H), lead('b', 'backend', 'delivered', NOW - 2 * H),
    lead('d1', 'design', 'delivered', NOW - 1 * H),
  ])
  expect(tree.teams.every(t => t.assignment === undefined)).toBe(true) // numbering is the filter's job
  const { visible } = filterInactiveTeams(tree, NOW)
  const badge = (k: string) => visible.find(t => t.key === k)!.assignment
  expect(badge('backend#a')).toEqual({ index: 1, total: 3 })
  expect(badge('backend#b')).toEqual({ index: 2, total: 3 })
  expect(badge('backend#c')).toEqual({ index: 3, total: 3 })
  expect(badge('design#d1')).toBeUndefined()
})

test('badge n/N numbers the visible nodes only: a hidden one gets none and the rest renumber', () => {
  const tree = build([lead('a', 'backend', 'delivered', NOW - 30 * H), lead('b', 'backend', 'delivered', NOW - 5 * H), lead('c', 'backend', 'delivered', NOW - 2 * H)])
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => [t.key, t.assignment])).toEqual([['backend#c', { index: 2, total: 2 }], ['backend#b', { index: 1, total: 2 }]])
  expect(hidden.map(t => [t.key, t.assignment])).toEqual([['backend#a', undefined]])
  // with only one left visible there is no badge at all
  const lone = filterInactiveTeams(build([lead('a', 'backend', 'delivered', NOW - 30 * H), lead('b', 'backend', 'delivered', NOW - 5 * H)]), NOW)
  expect(lone.visible.map(t => t.assignment)).toEqual([undefined])
})

test('badge n/N does not mix teams, and filtering never mutates the tree', () => {
  const tree = build([running('a', 'backend', NOW - 3 * H), running('d', 'design', NOW - 2 * H), running('b', 'backend', NOW - 1 * H)])
  const { visible } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => [t.key, t.assignment])).toEqual([
    ['backend#a', { index: 1, total: 2 }], ['design#d', undefined], ['backend#b', { index: 2, total: 2 }],
  ])
  expect(tree.teams.every(t => t.assignment === undefined)).toBe(true)
})

// ── One display order ────────────────────────────────────────────────────────

test('order: attention (input, failed, review; oldest start first), then running (oldest start first), then finished (newest activity first)', () => {
  const tree = build([
    lead('fin-old', 'backend', 'delivered', NOW - 9 * H, { lastMessageAt: NOW - 9 * H }),
    lead('fin-new', 'backend', 'delivered', NOW - 8 * H, { lastMessageAt: NOW - 1 * H }),
    lead('stop', 'ops', 'stopped', NOW - 7 * H, { lastMessageAt: NOW - 2 * H }),
    running('run-new', 'backend', NOW - 1 * H, { lastMessageAt: NOW }),
    running('run-old', 'design', NOW - 6 * H, { lastMessageAt: NOW - 6 * H }),
    lead('rev', 'design', 'delivered', NOW - 5 * H, { sessionStatus: 'needs-review' }),
    lead('fail-new', 'ops', 'failed', NOW - 2 * H),
    lead('fail-old', 'ops', 'failed', NOW - 4 * H),
    running('inp', 'design', NOW - 3 * H),
  ], id => id === 'inp')
  expect(tree.teams.map(t => t.latestSessionId)).toEqual([
    'inp', 'fail-old', 'fail-new', 'rev', 'run-old', 'run-new', 'fin-new', 'stop', 'fin-old',
  ])
})

test('order: a node working with a failed member counts as attention; running order ignores activity', () => {
  const tree = build([
    running('a', 'backend', NOW - 5 * H, { lastMessageAt: NOW }),
    running('b', 'design', NOW - 6 * H, { lastMessageAt: NOW - 5 * H }),
    running('c', 'ops', NOW - 2 * H),
    member('cm', 'c', 'ops', 'dev', 'failed', NOW - 1 * H),
  ])
  // c waits on the user (its member failed) and goes first; b started before a, whatever their activity
  expect(tree.teams.map(t => t.latestSessionId)).toEqual(['c', 'b', 'a'])
  // the order is a plain comparator: sorting any permutation gives the same result
  expect([...tree.teams].reverse().sort(compareTeamNodes).map(t => t.latestSessionId)).toEqual(['c', 'b', 'a'])
})

test('order: siblings of one team are not kept together', () => {
  const tree = build([
    running('b1', 'backend', NOW - 5 * H), running('d1', 'design', NOW - 4 * H), running('b2', 'backend', NOW - 3 * H),
  ])
  expect(tree.teams.map(t => t.key)).toEqual(['backend#b1', 'design#d1', 'backend#b2'])
})

// ── Counters ─────────────────────────────────────────────────────────────────

test('counters count assignments once each: a delivered one adds nothing, several of one team add up', () => {
  const tree = build([
    running('r1', 'backend', NOW - 5 * H), running('r2', 'backend', NOW - 4 * H),
    lead('f1', 'backend', 'failed', NOW - 3 * H),
    lead('v1', 'backend', 'delivered', NOW - 2 * H), lead('v2', 'backend', 'delivered', NOW - 1 * H),
    lead('rv', 'backend', 'delivered', NOW - 6 * H, { sessionStatus: 'needs-review' }),
    member('f1m', 'f1', 'backend', 'dev', 'failed', NOW - 3 * H),
  ])
  expect(tree.orchestrator).toMatchObject({ teamsWorking: 2, failed: 1, needsReview: 1, needsInput: 0 })
  const strip = buildStripModel(tree, NOW)
  expect(strip.all).toHaveLength(6)
  expect([strip.working, strip.attention]).toEqual([2, 2])
  // only delivered work left: nothing counts
  const quiet = build([lead('v1', 'backend', 'delivered', NOW - 2 * H), lead('v2', 'backend', 'delivered', NOW - 1 * H)])
  expect(quiet.orchestrator).toMatchObject({ teamsWorking: 0, failed: 0, needsReview: 0, needsInput: 0 })
  expect(buildStripModel(quiet, NOW)).toMatchObject({ working: 0, attention: 0, empty: false })
})

// ── Live-region announcements ────────────────────────────────────────────────

const visibleOf = (sessions: SessionMeta[], now = NOW, hasPendingPrompt?: (id: string) => boolean) =>
  filterInactiveTeams(build(sessions, hasPendingPrompt), now).visible
const snap = (sessions: SessionMeta[], now = NOW) => snapshotStates(visibleOf(sessions, now))

test('live region: only state changes are announced, never the first render', () => {
  const a = snap([running('l', 'backend', NOW)])
  expect(stateChanges(undefined, a)).toEqual([])
  const b = snap([lead('l', 'backend', 'delivered', NOW), running('m', 'design', NOW)])
  // the changes come in display order: the running node first, the delivered one after it
  expect(stateChanges(a, b)).toEqual([
    { key: 'team:design#m', name: 'Design', state: 'working' },
    { key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' },
  ])
  expect(stateChanges(b, b)).toEqual([])
})

test('a node going working → delivered is announced exactly once; later snapshots repeat nothing', () => {
  const working = snap([running('l', 'backend', NOW - H)])
  const delivered = snap([lead('l', 'backend', 'delivered', NOW - H)])
  expect(stateChanges(working, delivered)).toEqual([{ key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' }])
  expect(stateChanges(delivered, snap([lead('l', 'backend', 'delivered', NOW - H)]))).toEqual([])
  // still the same node a few hours later
  expect(stateChanges(delivered, snap([lead('l', 'backend', 'delivered', NOW - H)], NOW + 5 * H))).toEqual([])
})

test('a finished node that is new to the snapshot (delivered, idle, stopped-then-idle) is not announced; a new failure is', () => {
  const before = snap([running('l', 'backend', NOW - H)])
  const next = snap([running('l', 'backend', NOW - H), lead('v', 'backend', 'delivered', NOW - 2 * H), lead('f', 'design', 'failed', NOW - 2 * H)])
  expect(stateChanges(before, next).map(c => c.key)).toEqual(['team:design#f'])
})

test('a reorder, a renumbered badge or a node hiding announces nothing', () => {
  const sessions = (lNow: number) => [
    lead('a', 'backend', 'delivered', NOW - 20 * H, { lastMessageAt: NOW - 20 * H }),
    lead('b', 'backend', 'delivered', NOW - 10 * H, { lastMessageAt: lNow }),
    running('c', 'backend', NOW - 1 * H),
  ]
  const first = snap(sessions(NOW - 9 * H))
  // b gets newer activity: the finished nodes swap places
  expect(stateChanges(first, snap(sessions(NOW - 1 * H)))).toEqual([])
  // 6h later `a` has been idle for >24h and hides: `b` and `c` renumber, nobody is announced
  const later = NOW + 6 * H
  const afterHide = snap([sessions(NOW - 9 * H)[0]!, sessions(NOW - 9 * H)[1]!, running('c', 'backend', NOW - 1 * H)], later)
  expect(snapshotStates(visibleOf(sessions(NOW - 9 * H), later)).has('team:backend#a')).toBe(false)
  expect(stateChanges(first, afterHide)).toEqual([])
  expect([...afterHide.keys()].sort()).toEqual(['team:backend#b', 'team:backend#c'])
})

test('node keys are stable for the whole life of an assignment (the oldest key does not move when another finishes or hides)', () => {
  const keys = (sessions: SessionMeta[]) => build(sessions).teams.map(t => t.key).sort()
  const both = keys([running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  const aDone = keys([lead('a', 'backend', 'delivered', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  expect(both).toEqual(['backend#a', 'backend#b'])
  expect(aDone).toEqual(both)
  // the same for the live region: finishing the oldest announces only its own change
  const one = snap([running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  const two = snap([lead('a', 'backend', 'delivered', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  expect(stateChanges(one, two)).toEqual([{ key: 'team:backend#a', name: 'Backend', state: 'idle', outcome: 'delivered', assignment: { index: 1, total: 2 } }])
})

test('keys stay unique across teams, members and snapshot keys; a member key belongs to its node', () => {
  const sessions = [
    running('b1', 'backend', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H),
    running('d1', 'design', NOW - 2 * H), running('d2', 'design', NOW - 1 * H),
    member('m1', 'b1', 'backend', 'dev', 'running', NOW - 3 * H, { isProcessing: true }),
    member('m2', 'b2', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ]
  const tree = build(sessions)
  const teamKeys = tree.teams.map(t => t.key)
  expect(new Set(teamKeys).size).toBe(teamKeys.length)
  const snapshot = snapshotStates(tree.teams)
  expect(snapshot.size).toBe(tree.teams.length + tree.teams.reduce((n, t) => n + t.members.length, 0))
  expect(snapshot.has('member:backend#b1:dev')).toBe(true)
  expect(snapshot.has('member:backend#b2:dev')).toBe(true)
  // team slugs can't contain the separator, so an assignment node never shadows a team's direct node
  for (const t of tree.teams) expect(t.teamSlug.includes(ASSIGNMENT_KEY_SEPARATOR)).toBe(false)
})

test('snapshot entries carry the badge of a team node (text only), and members never carry one', () => {
  const visible = visibleOf([
    running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H),
    member('m', 'b', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  const snapshot = snapshotStates(visible)
  expect(snapshot.get('team:backend#a')!.assignment).toEqual({ index: 1, total: 2 })
  expect(snapshot.get('member:backend#b:dev')!.assignment).toBeUndefined()
  expect(stateChanges(new Map(), snapshot).find(c => c.key === 'member:backend#b:dev')).toEqual({ key: 'member:backend#b:dev', name: 'Dev', state: 'working' })
})

test('active branch: a working node, and a team while any of its members runs; idle/failed/review are not', () => {
  const tree = build([
    lead('b1', 'backend', 'delivered', NOW - 2 * H),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    lead('d1', 'design', 'failed', NOW - 2 * H),
    lead('x1', 'ops', 'delivered', NOW - 2 * H),
  ])
  const by = (k: string) => tree.teams.find(t => t.key === k)!
  expect(isBranchActive(by('backend#b1'))).toBe(true)
  expect(isBranchActive(by('backend#b1').members[0]!)).toBe(true)
  expect(isBranchActive(by('design#d1'))).toBe(false)
  expect(isBranchActive(by('ops#x1'))).toBe(false)
})

// ── Verification additions: edge cases around members, direct nodes and the 24h boundary ──────────

test('stateChanges: a delivered outcome appearing on an unchanged state is itself a change; a vanished one too', () => {
  const entry = (outcome?: 'delivered') => new Map([['team:backend#l', { name: 'Backend', state: 'idle' as const, ...(outcome ? { outcome } : {}) }]])
  expect(stateChanges(entry(), entry('delivered'))).toEqual([{ key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' }])
  expect(stateChanges(entry('delivered'), entry())).toEqual([{ key: 'team:backend#l', name: 'Backend', state: 'idle' }])
  expect(stateChanges(entry('delivered'), entry('delivered'))).toEqual([])
})

test('24h rule: one millisecond past the boundary hides a finished node, and its own running or blocked member keeps it', () => {
  const justPast = build([lead('p', 'backend', 'delivered', NOW - MAPPED_VIEW_TEAM_IDLE_HIDE_MS - 1)])
  expect(filterInactiveTeams(justPast, NOW).hidden.map(t => t.key)).toEqual(['backend#p'])
  const oldLead = (extra: SessionMeta[], prompt?: (id: string) => boolean) =>
    filterInactiveTeams(build([lead('l', 'backend', 'delivered', NOW - 40 * H), ...extra], prompt), NOW)
  // a member that is still running keeps its (old, delivered) lead on the map, shown as Working
  const run = oldLead([member('m', 'l', 'backend', 'dev', 'running', NOW - 40 * H, { isProcessing: true })])
  expect(run.hidden).toEqual([])
  expect([run.visible[0]!.state, run.visible[0]!.outcome]).toEqual(['working', undefined])
  // a member blocked on a prompt does too
  const blocked = oldLead([member('m', 'l', 'backend', 'dev', 'running', NOW - 40 * H)], id => id === 'm')
  expect(blocked.hidden).toEqual([])
  expect(blocked.visible[0]!.state).toBe('needs-input')
  // a delivered member under an old delivered lead does not
  expect(oldLead([member('m', 'l', 'backend', 'dev', 'delivered', NOW - 40 * H)]).hidden.map(t => t.key)).toEqual(['backend#l'])
})

test('a team with direct member delegations and one lead: two nodes, numbered together, each with its own session and counters', () => {
  const tree = build([
    lead('l', 'backend', 'delivered', NOW - 3 * H),
    member('lm', 'l', 'backend', 'dev', 'delivered', NOW - 3 * H),
    member('d1', 'orch', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
    member('d2', 'orch', 'backend', 'lead', 'delivered', NOW - 1 * H),
  ])
  expect(tree.teams.map(t => t.key).sort()).toEqual(['backend', 'backend#l'])
  const direct = tree.teams.find(t => t.key === 'backend')!
  const assigned = tree.teams.find(t => t.key === 'backend#l')!
  expect([assigned.state, assigned.outcome, assigned.latestSessionId, assigned.members.map(m => m.latestSessionId)]).toEqual(['idle', 'delivered', 'l', ['lm']])
  // the lead-less node never claims "Delivered" (there is no lead to deliver) and opens its newest member
  expect([direct.state, direct.outcome, direct.latestSessionId, direct.members.map(m => m.key).sort()]).toEqual(['working', undefined, 'd2', ['dev', 'lead']])
  expect(tree.orchestrator).toMatchObject({ teamsWorking: 1, failed: 0, needsReview: 0, needsInput: 0 })
  const { visible } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => [t.key, t.assignment])).toEqual([['backend', { index: 2, total: 2 }], ['backend#l', { index: 1, total: 2 }]])
  const strip = buildStripModel(tree, NOW)
  expect([strip.working, strip.attention]).toEqual([1, 0])
})

test('a member finishing under a delivered lead: the node goes Working → Delivered and the member Working → Idle, each announced once', () => {
  const sessions = (memberRunning: boolean) => [
    lead('l', 'backend', 'delivered', NOW - 5 * H),
    member('m', 'l', 'backend', 'dev', memberRunning ? 'running' : 'delivered', NOW - H, memberRunning ? { isProcessing: true } : {}),
  ]
  const during = snap(sessions(true))
  expect(during.get('team:backend#l')).toMatchObject({ state: 'working' })
  expect(during.get('team:backend#l')!.outcome).toBeUndefined()
  const after = snap(sessions(false))
  expect(stateChanges(during, after)).toEqual([
    { key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' },
    { key: 'member:backend#l:dev', name: 'Dev', state: 'idle' },
  ])
  expect(stateChanges(after, snap(sessions(false)))).toEqual([])
})

// ── Team workers (docs/design/team-workers.md §12.2, §13) ──────────────────────

const worker = (id: string, parent: string, workerId: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}, model = 'haiku-5-5') =>
  mk(id, {
    parentSessionId: parent,
    lastMessageAt: at,
    ...extra,
    // `extra.delegation` overrides the status text only: the worker identity always stays
    delegation: {
      ...del('worker', status, at, { worker: { teamSlug: 'backend', memberId: 'dev', workerId, connection: 'main', model, modeCeiling: 'ask', sourceCeiling: [] } }),
      ...(extra.delegation ?? {}),
      worker: { teamSlug: 'backend', memberId: 'dev', workerId, connection: 'main', model, modeCeiling: 'ask', sourceCeiling: [] },
    },
  })

describe('Team Activity sessions represented by normal Map cards', () => {
  const active = running('active', 'backend', NOW - H)
  const before = member('old-member', active.id, 'backend', 'dev', 'delivered', NOW - 3 * H)
  const current = member('current-member', active.id, 'backend', 'dev', 'running', NOW - H)
  const nested = worker('active-worker', before.id, 'helper', 'running', NOW)
  const idle = worker('idle-worker', current.id, 'idle', 'stopped', NOW - H)
  const expandedMembers = new Set([mappedMemberId('backend#active', 'dev')])

  test('retains visible work, pins old failures, and excludes history and out-of-scope sessions', () => {
    const sessions = [
      active, before, current, nested, idle,
      lead('recent-delivered', 'backend', 'delivered', NOW - H),
      lead('old-delivered', 'backend', 'delivered', NOW - 25 * H),
      lead('old-stopped', 'backend', 'stopped', NOW - 25 * H),
      lead('old-failed', 'backend', 'failed', NOW - 25 * H),
      running('hidden', 'design', NOW, { hidden: true }),
      running('archived', 'design', NOW, { isArchived: true }),
      running('private', 'design', NOW, { isPrivate: true }),
      member('private-child', 'private', 'design', 'ux', 'running', NOW),
      running('foreign', 'design', NOW, { workspaceId: 'another-workspace' }),
      member('foreign-child', 'foreign', 'design', 'ux', 'running', NOW),
      running('other-project', 'design', NOW, { projectId: 'other' }),
    ]
    const history = buildDelegationRows(ORCH.id, sessions)
    const tree = build(sessions)
    expect(mappedActivityRows(tree, history, new Set(), NOW).map(({ session, depth }) => [session.id, depth])).toEqual([
      ['old-failed', 0], ['active', 0], ['current-member', 1], ['active-worker', 2], ['recent-delivered', 0],
    ])
    expect(history.map(row => row.session.id)).toContain('old-delivered')
    expect(mappedActivityRows(tree, history, expandedMembers, NOW).map(row => row.session.id)).toContain(idle.id)
  })

  test('keeps the open chat subtree and follows worker completion and expansion', () => {
    const sessions = [active, before, current, nested, idle]
    const memberHistory = buildDelegationRows(before.id, sessions)
    expect(mappedActivityRows(build(sessions), memberHistory, new Set(), NOW).map(({ session, depth }) => [session.id, depth]))
      .toEqual([[nested.id, 0]])
    const completed = worker(nested.id, before.id, 'helper', 'delivered', NOW)
    const updated = [active, before, current, completed, idle]
    const tree = build(updated)
    const history = buildDelegationRows(ORCH.id, updated)
    expect(mappedActivityRows(tree, history, new Set(), NOW).map(row => row.session.id)).toEqual([active.id, current.id])
    expect(mappedActivityRows(tree, history, expandedMembers, NOW).map(row => row.session.id)).toEqual([active.id, current.id, idle.id, nested.id])
  })
})

// The real shared rollup: MappedView passes it, so the tests exercise it too
const rollup = rollupCost
const usage = (costUsd: number, extra: { costUnknown?: true; totalTokens?: number } = {}) => ({ tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 100, contextTokens: 0, costUsd, ...extra } })
const buildWith = (sessions: SessionMeta[], withRollup = true) =>
  buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: TEAMS, ...(withRollup ? { rollup } : {}) })
const devOf = (tree: ReturnType<typeof build>) => tree.teams.find(t => t.teamSlug === 'backend')?.members.find(m => m.key === 'dev') as MappedMemberNode

const baseTeam = (...extra: SessionMeta[]) => [
  lead('l', 'backend', 'running', NOW - 2 * H, { isProcessing: true }),
  member('m', 'l', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
  ...extra,
]

describe('worker nodes', () => {
  test('a worker task hangs under the member that started it, keyed by worker id; it never becomes a team lead', () => {
    const tree = build(baseTeam(
      worker('w1', 'm', 'formatter', 'running', NOW - 1 * H, { isProcessing: true }),
      worker('w2', 'm', 'formatter', 'delivered', NOW - 5 * H),
      worker('w3', 'm', 'linker', 'delivered', NOW - 4 * H),
    ))
    const be = tree.teams[0]!
    expect(be.latestSessionId).toBe('l')
    expect(tree.teams.map(t => t.key)).toEqual(['backend#l'])
    const dev = devOf(tree)
    expect(dev.workers.map(w => [w.key, w.kind, w.name, w.state, w.model])).toEqual([
      ['formatter', 'worker', 'Formatter', 'working', 'haiku-5-5'],
      ['linker', 'worker', 'Linker', 'idle', 'haiku-5-5'],
    ])
    const formatter = dev.workers[0]!
    expect(formatter.latestSessionId).toBe('w1')
    expect(formatter.currentTask).toBe(`task ${NOW - 1 * H}`)
    expect(formatter.recent.map(r => r.sessionId)).toEqual(['w2'])
    expect(dev.workerSummary).toEqual({ working: 1, idle: 1, attention: 0, total: 2 })
  })

  test('worker names come from the supplied names, else the humanized id', () => {
    const tree = buildMappedTree({
      orchestrator: ORCH, sessions: [ORCH, ...baseTeam(worker('w', 'm', 'csv-cleaner', 'delivered', NOW - H))], teams: TEAMS,
      workerNames: new Map([['backend/dev/csv-cleaner', 'CSV cleaner']]),
    })
    expect(devOf(tree).workers[0]!.name).toBe('CSV cleaner')
    expect(devOf(build(baseTeam(worker('w', 'm', 'csv-cleaner', 'delivered', NOW - H)))).workers[0]!.name).toBe('Csv cleaner')
  })

  test('a running worker keeps the team running; a failed one lifts attention and the orchestrator failed count', () => {
    const quiet = build([
      lead('l', 'backend', 'delivered', NOW - 2 * H), member('m', 'l', 'backend', 'dev', 'delivered', NOW - 2 * H),
      worker('w', 'm', 'f', 'running', NOW - H, { isProcessing: true }),
    ])
    expect(quiet.teams[0]!.running).toBe(true)
    expect(isBranchActive(devOf(quiet).workers[0]!)).toBe(true)

    const failed = build([
      lead('l', 'backend', 'delivered', NOW - 2 * H), member('m', 'l', 'backend', 'dev', 'delivered', NOW - 2 * H),
      worker('w', 'm', 'f', 'failed', NOW - H, { delegation: del('worker', 'failed', NOW - H, { summary: 'bad input' }) }),
    ])
    expect(devOf(failed).workers[0]).toMatchObject({ state: 'failed', currentTask: 'bad input' })
    expect(failed.teams[0]!.attention).toBe(true)
  })

  test('a worker whose member has no session in the project is not shown (nothing to hang it under)', () => {
    const tree = build([lead('l', 'backend', 'delivered', NOW - H), worker('w', 'ghost', 'f', 'running', NOW, { isProcessing: true })])
    expect(devOf(tree)).toBeUndefined()
  })

  test('workers join the live-region snapshot, so a failure is announced', () => {
    const before = snapshotStates(build(baseTeam(worker('w', 'm', 'f', 'running', NOW - H, { isProcessing: true }))).teams)
    const after = snapshotStates(build(baseTeam(worker('w', 'm', 'f', 'failed', NOW - H, { delegation: del('worker', 'failed', NOW - H) }))).teams)
    const key = 'worker:backend#l:dev:f'
    expect(before.get(key)?.state).toBe('working')
    expect(stateChanges(before, after)).toEqual([{ key, name: 'F', state: 'failed' }])
  })

  test('summary counts split working, attention and idle', () => {
    const tree = build(baseTeam(
      worker('a', 'm', 'a', 'running', NOW, { isProcessing: true }),
      worker('b', 'm', 'b', 'failed', NOW - H, { delegation: del('worker', 'failed', NOW - H) }),
      worker('c', 'm', 'c', 'delivered', NOW - 2 * H, { sessionStatus: 'needs-review' }),
      worker('d', 'm', 'd', 'delivered', NOW - 3 * H),
      worker('e', 'm', 'e', 'stopped', NOW - 4 * H),
    ))
    expect(summarizeWorkers(devOf(tree).workers)).toEqual({ working: 1, idle: 2, attention: 2, total: 5 })
  })
})

describe('workers under assignment nodes', () => {
  test('each assignment node keeps its own member and the workers that member started', () => {
    const tree = build([
      lead('a', 'backend', 'delivered', NOW - 6 * H), member('ma', 'a', 'backend', 'dev', 'delivered', NOW - 6 * H),
      worker('wa', 'ma', 'formatter', 'delivered', NOW - 5 * H),
      lead('b', 'backend', 'running', NOW - 2 * H, { isProcessing: true }), member('mb', 'b', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
      worker('wb1', 'mb', 'formatter', 'running', NOW - H, { isProcessing: true }),
      worker('wb2', 'mb', 'linker', 'running', NOW - H, { isProcessing: true }),
    ])
    const byKey = new Map(tree.teams.map(t => [t.key, t]))
    const a = byKey.get('backend#a')!.members[0]!, b = byKey.get('backend#b')!.members[0]!
    expect(a.workers.map(w => [w.key, w.latestSessionId])).toEqual([['formatter', 'wa']])
    expect(b.workers.map(w => [w.key, w.latestSessionId]).sort()).toEqual([['formatter', 'wb1'], ['linker', 'wb2']])
    // the finished assignment's worker doesn't make it "running"
    expect(byKey.get('backend#a')!.running).toBe(false)
    expect(byKey.get('backend#b')!.running).toBe(true)
    // workers are keyed per node in the snapshot, so the same worker id under two assignments stays apart
    const keys = [...snapshotStates(tree.teams).keys()].filter(k => k.startsWith('worker:')).sort()
    expect(keys).toEqual(['worker:backend#a:dev:formatter', 'worker:backend#b:dev:formatter', 'worker:backend#b:dev:linker'])
  })

  test('a worker started by a direct member delegation sits under the direct node', () => {
    const tree = build([member('dm', 'orch', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }), worker('w', 'dm', 'formatter', 'running', NOW - H, { isProcessing: true })])
    expect(tree.teams.map(t => t.key)).toEqual(['backend'])
    expect(devOf(tree).workers.map(w => w.key)).toEqual(['formatter'])
  })
})

describe('visibleWorkers (collapse rules)', () => {
  const sessionsFor = (specs: Array<[string, SessionDelegation['status'], number, Partial<SessionMeta>?]>) =>
    baseTeam(...specs.map(([id, status, at, extra]) => worker(`s-${id}`, 'm', id, status, at, extra ?? {})))
  const dev = (specs: Parameters<typeof sessionsFor>[0]) => devOf(build(sessionsFor(specs)))
  const run = { isProcessing: true }

  test('idle workers draw no nodes by default', () => {
    const m = dev([['a', 'delivered', NOW - H], ['b', 'delivered', NOW - 2 * H]])
    expect(visibleWorkers(m, { showIdle: false, now: NOW })).toEqual({ nodes: [], moreRunning: 0 })
  })

  test('running workers show; failed and needs-review stay pinned however old', () => {
    const m = dev([
      ['run', 'running', NOW - H, run],
      ['bad', 'failed', NOW - 100 * H, { delegation: del('worker', 'failed', NOW - 100 * H) }],
      ['rev', 'delivered', NOW - 90 * H, { sessionStatus: 'needs-review' }],
      ['idle', 'delivered', NOW - 2 * H],
    ])
    expect(visibleWorkers(m, { showIdle: false, now: NOW }).nodes.map(w => w.key)).toEqual(['run', 'bad', 'rev'])
  })

  test('expanding adds idle workers seen in the last 24h; older idle ones stay in the chip only (24h rule)', () => {
    const m = dev([['recent', 'delivered', NOW - 2 * H], ['old', 'delivered', NOW - 30 * H], ['stopped', 'stopped', NOW - 3 * H]])
    expect(visibleWorkers(m, { showIdle: true, now: NOW }).nodes.map(w => w.key).sort()).toEqual(['recent', 'stopped'])
    expect(m.workerSummary.idle).toBe(3)
  })

  test('more than 6 running: the first 6 by recent activity plus a "+n more", pinned failures still shown', () => {
    const specs: Array<[string, SessionDelegation['status'], number, Partial<SessionMeta>?]> = Array.from({ length: 9 }, (_, i) => [`r${i}`, 'running', NOW - (i + 1) * 10 * 60_000, run])
    specs.push(['bad', 'failed', NOW - 50 * H, { delegation: del('worker', 'failed', NOW - 50 * H) }])
    const v = visibleWorkers(dev(specs), { showIdle: false, now: NOW })
    expect(MAX_RUNNING_WORKER_NODES).toBe(6)
    expect(v.nodes.map(w => w.key)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'bad'])
    expect(v.moreRunning).toBe(3)
  })

  test('exactly 6 running has no "+n more"', () => {
    const specs: Array<[string, SessionDelegation['status'], number, Partial<SessionMeta>?]> = Array.from({ length: 6 }, (_, i) => [`r${i}`, 'running', NOW - i * 60_000, run])
    expect(visibleWorkers(dev(specs), { showIdle: false, now: NOW })).toMatchObject({ moreRunning: 0 })
  })
})

describe('cost per card', () => {
  test('member = own sessions + its workers; team = lead + members + workers; no session counted twice; "of which workers"', () => {
    const tree = buildWith([
      lead('l', 'backend', 'running', NOW - 2 * H, { isProcessing: true, ...usage(0.5) }),
      member('m', 'l', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true, ...usage(1) }),
      worker('w1', 'm', 'f', 'delivered', NOW - H, usage(0.2)),
      worker('w2', 'm', 'f', 'delivered', NOW - 90 * 60_000, usage(0.1)),
    ])
    const dev = devOf(tree)
    expect(dev.cost!.workersCostUsd).toBeCloseTo(0.3, 6)
    expect([dev.cost!.incomplete, dev.cost!.unknown]).toEqual([false, false])
    expect(dev.cost!.costUsd).toBeCloseTo(1.3, 6)
    expect(dev.workers[0]!.cost!.costUsd).toBeCloseTo(0.3, 6)
    expect(dev.workers[0]!.cost!.workersCostUsd).toBeCloseTo(0.3, 6)
    expect(tree.teams[0]!.cost!.costUsd).toBeCloseTo(1.8, 6)
    expect(tree.teams[0]!.cost!.workersCostUsd).toBeCloseTo(0.3, 6)
    expect(costDisplay(dev.cost)).toEqual({ kind: 'known', total: '$1.30', workers: '$0.30' })
  })

  test('a team with several members adds each once; a member reused over time adds each of its sessions', () => {
    const tree = buildWith([
      lead('l', 'backend', 'delivered', NOW - 5 * H, usage(0.1)),
      member('m1', 'l', 'backend', 'dev', 'delivered', NOW - 5 * H, usage(1)),
      member('m2', 'l', 'backend', 'dev', 'delivered', NOW - 4 * H, usage(2)),
      member('m3', 'l', 'backend', 'qa', 'delivered', NOW - 3 * H, usage(4)),
    ])
    expect(devOf(tree).cost!.costUsd).toBeCloseTo(3, 6)
    expect(tree.teams[0]!.cost!.costUsd).toBeCloseTo(7.1, 6)
  })

  test('an unpriced worker task: the worker shows "n/a"; its member\'s total, priced elsewhere, becomes "at least"', () => {
    const tree = buildWith([
      lead('l', 'backend', 'running', NOW - 2 * H, { isProcessing: true }),
      member('m', 'l', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true, ...usage(1) }),
      worker('w', 'm', 'f', 'delivered', NOW - H, usage(0, { costUnknown: true })),
    ])
    const dev = devOf(tree)
    expect([dev.workers[0]!.cost!.incomplete, dev.workers[0]!.cost!.unknown]).toEqual([true, true])
    expect(costDisplay(dev.workers[0]!.cost)).toEqual({ kind: 'unknown' })
    expect([dev.cost!.incomplete, dev.cost!.unknown]).toEqual([true, false])
    expect(costDisplay(dev.cost)).toEqual({ kind: 'at-least', total: '$1.00' })
  })

  test('a known part plus an unknown part is "at least"; nothing priced is "n/a"; no rollup means no cost', () => {
    const mixed = buildWith(baseTeam(worker('w', 'm', 'f', 'delivered', NOW - H, usage(0.4, { costUnknown: true }))))
    expect(costDisplay(devOf(mixed).cost)).toEqual({ kind: 'at-least', total: '$0.40', workers: '$0.40' })
    expect(devOf(buildWith(baseTeam(worker('w', 'm', 'f', 'delivered', NOW - H, usage(0))), false)).cost).toBeUndefined()
    expect(costDisplay(undefined)).toBeUndefined()
  })

  test('formatting: tiny amounts never read $0.00', () => {
    expect(costDisplay({ costUsd: 0.004, workersCostUsd: 0, incomplete: false, unknown: false })).toEqual({ kind: 'known', total: '<$0.01' })
    expect(costDisplay({ costUsd: 12.345, workersCostUsd: 0, incomplete: false, unknown: false })).toEqual({ kind: 'known', total: '$12.35' })
    expect(costDisplay({ costUsd: 0, workersCostUsd: 0, incomplete: false, unknown: false })).toEqual({ kind: 'known', total: '$0.00' })
  })
})
