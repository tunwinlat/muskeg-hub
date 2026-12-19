import { beforeAll, describe, expect, mock, test } from 'bun:test'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { buildStripModel } from '../orchestrator-console'
import { buildMappedTree, compareTeamNodes, snapshotStates, stateChanges, summarizeWorkers, visibleWorkers } from '../mapped-tree'
import { countDelegations, delegationDisplayStatus, buildDelegationRows } from '../../teams/chat/team-chat-helpers'

// MappedView pulls in @craft-agent/ui (pdfjs worker via Vite's `?url`) and the app shell context.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))

let stateKeyOf: typeof import('../MappedView').stateKeyOf
let STATE_KEY: typeof import('../MappedView').STATE_KEY
let STATE_TONE: typeof import('../MappedView').STATE_TONE
beforeAll(async () => {
  ;({ stateKeyOf, STATE_KEY, STATE_TONE } = await import('../MappedView'))
})

const H = 60 * 60 * 1000
const NOW = 1_000 * H
const TEAMS = [{ slug: 'backend', name: 'Backend', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead', role: 'r' }, { id: 'dev', name: 'Dev', role: 'r' }] } as unknown as AgentTeam]
const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', projectId: 'p', ...extra })
const del = (kind: SessionDelegation['kind'], status: SessionDelegation['status'], at: number, extra: Partial<SessionDelegation> = {}): SessionDelegation =>
  ({ kind, status, title: `task ${at}`, task: 'do it', startedAt: at, updatedAt: at, ...extra })
const ORCH = mk('orch', { name: 'Orchestrator' })
const lead = (id: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}, d: Partial<SessionDelegation> = {}) =>
  mk(id, { parentSessionId: 'orch', team: { teamSlug: 'backend', profileId: 'lead' }, delegation: del('team', status, at, d), lastMessageAt: at, ...extra })
const member = (id: string, parent: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: parent, team: { teamSlug: 'backend', profileId: 'dev' }, delegation: del('member', status, at), lastMessageAt: at, ...extra })
const build = (sessions: SessionMeta[]) => buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: TEAMS })

const dismissedAt = (at: number) => ({ failedDismissal: { delegationFailedAt: at, dismissedAt: at } })

describe('a dismissed delegation failure is not attention, but still reads as failed', () => {
  test('failed → failed-dismissed: keeps the failure summary, drops out of attention and the failed count', () => {
    const open = build([lead('f', 'failed', NOW - 2 * H, {}, { summary: 'build broke' })])
    expect(open.teams[0]).toMatchObject({ state: 'failed', attention: true, currentTask: 'build broke', dismissSessionId: 'f' })
    expect(open.orchestrator.failed).toBe(1)

    const done = build([lead('f', 'failed', NOW - 2 * H, dismissedAt(NOW - 2 * H), { summary: 'build broke' })])
    const team = done.teams[0]!
    expect(team).toMatchObject({ state: 'failed-dismissed', attention: false, currentTask: 'build broke' })
    expect(team.dismissSessionId).toBeUndefined()
    expect(done.orchestrator.failed).toBe(0)
    expect(stateKeyOf(team)).toBe('mappedView.state.failedDismissed')
    expect(STATE_TONE['failed-dismissed']).not.toBe(STATE_TONE.failed)
    expect(STATE_KEY['failed-dismissed']).toBe('mappedView.state.failedDismissed')
  })

  test('a delegation that fails again later (newer updatedAt) is failed again', () => {
    const tree = build([lead('f', 'failed', NOW - 2 * H, { failedDismissal: { delegationFailedAt: NOW - 3 * H, dismissedAt: NOW - 3 * H } })])
    expect(tree.teams[0]).toMatchObject({ state: 'failed', attention: true })
  })

  test('the strip: a dismissed failure is not an attention chip, and sorts with the finished nodes', () => {
    const tree = build([
      lead('dismissed', 'failed', NOW - 5 * H, dismissedAt(NOW - 5 * H)),
      lead('open', 'failed', NOW - 4 * H),
    ])
    const strip = buildStripModel(tree, NOW)
    expect(strip.all.map(c => [c.sessionId, c.state, c.attention])).toEqual([
      ['open', 'failed', true],
      ['dismissed', 'failed-dismissed', false],
    ])
    expect(strip.attention).toBe(1)
    const [dismissed, open] = [tree.teams.find(t => t.latestSessionId === 'dismissed')!, tree.teams.find(t => t.latestSessionId === 'open')!]
    expect(compareTeamNodes(open, dismissed)).toBeLessThan(0)
  })

  test('a failed member: pins and counts as attention until dismissed; a dismissed one lifts neither the team nor the count', () => {
    const l = lead('l', 'delivered', NOW - 30 * H)
    const open = build([l, member('m', 'l', 'failed', NOW - 3 * H)])
    expect(open.teams[0]).toMatchObject({ state: 'failed', attention: true })
    expect(open.teams[0]!.dismissSessionId).toBeUndefined() // lifted from the member: dismissed on the member's card
    expect(open.teams[0]!.members[0]).toMatchObject({ state: 'failed', dismissSessionId: 'm' })

    const done = build([l, member('m', 'l', 'failed', NOW - 3 * H, dismissedAt(NOW - 3 * H))])
    expect(done.teams[0]).toMatchObject({ state: 'idle', attention: false })
    expect(done.teams[0]!.members[0]).toMatchObject({ state: 'failed-dismissed' })
    expect(done.teams[0]!.members[0]!.dismissSessionId).toBeUndefined()
    expect(done.orchestrator.failed).toBe(0)
  })

  test('workers: a dismissed failure is not pinned and not counted as attention', () => {
    const l = lead('l', 'delivered', NOW - 30 * H)
    const m = member('m', 'l', 'delivered', NOW - 30 * H)
    const w = (id: string, extra: Partial<SessionMeta>) => mk(id, {
      parentSessionId: 'm', team: { teamSlug: 'backend', profileId: 'dev' },
      delegation: del('worker', 'failed', NOW - H), lastMessageAt: NOW - H, ...extra,
    })
    const tree = build([l, m, w('w1', {}), w('w2', dismissedAt(NOW - H))])
    const mem = tree.teams[0]!.members[0]!
    const states = Object.fromEntries(mem.workers.map(x => [x.latestSessionId, x.state]))
    expect(states).toEqual({ w1: 'failed', w2: 'failed-dismissed' })
    expect(summarizeWorkers(mem.workers)).toMatchObject({ attention: 1 })
    expect(visibleWorkers(mem, { showIdle: false, now: NOW }).nodes.map(n => n.latestSessionId)).toEqual(['w1'])
  })

  test('first sight of a dismissed node does not announce; dismissing a failed one is announced as a state change', () => {
    const open = snapshotStates(build([lead('f', 'failed', NOW - 2 * H)]).teams)
    const done = snapshotStates(build([lead('f', 'failed', NOW - 2 * H, dismissedAt(NOW - 2 * H))]).teams)
    expect(stateChanges(new Map(), done)).toEqual([])
    expect(stateChanges(open, done).map(c => c.state)).toEqual(['failed-dismissed'])
  })
})

describe('team activity strip: delegation display status', () => {
  const rows = (...s: SessionMeta[]) => buildDelegationRows('orch', [ORCH, ...s])
  test('failed-dismissed is its own status and counts under "dismissed", not "failed"', () => {
    const open = lead('a', 'failed', NOW - H)
    const dismissed = lead('b', 'failed', NOW - H, dismissedAt(NOW - H))
    expect(delegationDisplayStatus(open as never)).toBe('failed')
    expect(delegationDisplayStatus(dismissed as never)).toBe('failed-dismissed')
    expect(countDelegations(rows(open, dismissed))).toEqual({ needsApproval: 0, running: 0, done: 0, failed: 1, dismissed: 1, stopped: 0 })
  })

  test('a failure after the dismissal is failed again', () => {
    const again = lead('c', 'failed', NOW - H, { failedDismissal: { delegationFailedAt: NOW - 2 * H, dismissedAt: NOW - 2 * H } })
    expect(delegationDisplayStatus(again as never)).toBe('failed')
  })
})
