import { describe, expect, it } from 'bun:test'
import type { AgentTeam, SessionDelegation, TeamProfile } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import {
  buildVisibleDelegationRows,
  buildDelegationRows,
  canChangeTeam,
  canSelectTeam,
  buildDelegationRowsFromIndex,
  canStopDelegation,
  indexDelegations,
  sameDelegationIndex,
  activeDelegationCount,
  countDelegations,
  delegationDisplayStatus,
  formatAge,
  formatDuration,
  humanizeSlug,
  resolveTeamBinding,
  sameDelegationRows,
  shouldShowTeamPicker,
  stripExpanded,
  summaryParts,
  teamBadgeInfo,
  teamHasLead,
  teamLead,
} from '../team-chat-helpers'

function profile(id: string, extra: Partial<TeamProfile> = {}): TeamProfile {
  return { id, name: humanizeSlug(id), role: `${id} role`, sources: [], skills: [], instructions: '', path: `/p/${id}.md`, ...extra }
}

const team: AgentTeam = {
  slug: 'sec',
  name: 'Cyber Security',
  description: '',
  icon: '🛡️',
  lead: 'security-lead',
  charter: '',
  profiles: [profile('security-lead', { icon: '🧭', name: 'Security Lead' }), profile('pentester')],
  path: '/teams/sec',
}

function delegation(extra: Partial<SessionDelegation> = {}): SessionDelegation {
  return { kind: 'member', title: 'Task', task: 'Do it', status: 'running', startedAt: 1000, updatedAt: 1000, ...extra }
}

function meta(id: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return { id, workspaceId: 'ws', ...extra }
}

describe('team binding lookup', () => {
  it('resolves team, profile and lead flag', () => {
    const r = resolveTeamBinding([team], { teamSlug: 'sec', profileId: 'security-lead' })
    expect(r?.team?.name).toBe('Cyber Security')
    expect(r?.profile?.name).toBe('Security Lead')
    expect(r?.isLead).toBe(true)
    expect(resolveTeamBinding([team], { teamSlug: 'sec', profileId: 'pentester' })?.isLead).toBe(false)
    expect(resolveTeamBinding([team], undefined)).toBeUndefined()
  })
  it('falls back to readable slugs when the team is not loaded', () => {
    expect(teamBadgeInfo([], { teamSlug: 'red-team', profileId: 'web-tester' })).toEqual({
      icon: undefined, label: 'Web tester', teamName: 'Red team', role: undefined,
    })
    expect(teamBadgeInfo([team], { teamSlug: 'sec', profileId: 'security-lead' })).toEqual({
      icon: '🧭', label: 'Security Lead', teamName: 'Cyber Security', role: 'security-lead role',
    })
    // A profile without an icon shows the team's
    expect(teamBadgeInfo([team], { teamSlug: 'sec', profileId: 'pentester' }).icon).toBe('🛡️')
  })
  it('finds the lead strictly: no fallback to another profile (#24)', () => {
    expect(teamLead(team)?.id).toBe('security-lead')
    expect(teamHasLead(team)).toBe(true)
    // lead points to a missing profile: the server's leadOf has no fallback, so neither does the picker
    expect(teamLead({ ...team, lead: 'gone' })).toBeUndefined()
    expect(teamHasLead({ ...team, lead: 'gone' })).toBe(false)
    // empty lead (unset) never matches a profile
    expect(teamLead({ ...team, lead: '' })).toBeUndefined()
    expect(teamLead({ ...team, lead: undefined as unknown as string })).toBeUndefined()
    expect(teamLead({ ...team, profiles: [] })).toBeUndefined()
    expect(teamHasLead({ ...team, profiles: [] })).toBe(false)
    // lead is an exact id match, not a role/name match
    expect(teamLead({ ...team, lead: 'Security Lead' })).toBeUndefined()
    expect(teamLead({ ...team, lead: 'pentester' })?.id).toBe('pentester')
  })
})

describe('team picker rules', () => {
  it('does not offer a team without a usable lead, unless it is already the session team (#24)', () => {
    const noLead = { ...team, slug: 'broken', lead: 'gone' }
    expect(canSelectTeam(team, null)).toBe(true)
    expect(canSelectTeam(noLead, null)).toBe(false)
    expect(canSelectTeam(noLead, 'sec')).toBe(false)
    expect(canSelectTeam(noLead, 'broken')).toBe(true)
    expect(canSelectTeam({ ...noLead, profiles: [] }, null)).toBe(false)
  })
  it('allows changing only before the first message', () => {
    expect(canChangeTeam(meta('a'))).toBe(true)
    expect(canChangeTeam(meta('a', { messageCount: 0 }))).toBe(true)
    expect(canChangeTeam(meta('a', { messageCount: 1 }))).toBe(false)
    expect(canChangeTeam(meta('a', { isProcessing: true }))).toBe(false)
    expect(canChangeTeam(meta('a', { lastMessageRole: 'user' }))).toBe(false)
    expect(canChangeTeam(undefined)).toBe(false)
  })
  it('hides the picker when there are no teams and no binding', () => {
    expect(shouldShowTeamPicker(0, undefined)).toBe(false)
    expect(shouldShowTeamPicker(2, undefined)).toBe(true)
    expect(shouldShowTeamPicker(0, { teamSlug: 'sec', profileId: 'x' })).toBe(true)
  })
})

describe('buildDelegationRows', () => {
  it('lists delegated children and their own delegations depth-first by start time', () => {
    const sessions = [
      meta('chief'),
      meta('lead-b', { parentSessionId: 'chief', delegation: delegation({ kind: 'team', startedAt: 20 }) }),
      meta('lead-a', { parentSessionId: 'chief', delegation: delegation({ kind: 'team', startedAt: 10 }) }),
      meta('member-a1', { parentSessionId: 'lead-a', delegation: delegation({ startedAt: 15 }) }),
      meta('plain-child', { parentSessionId: 'chief' }), // not delegated
      meta('under-plain', { parentSessionId: 'plain-child', delegation: delegation() }), // not reached
      meta('other', { parentSessionId: 'elsewhere', delegation: delegation() }),
    ]
    const rows = buildDelegationRows('chief', sessions)
    expect(rows.map(r => [r.session.id, r.depth])).toEqual([
      ['lead-a', 0],
      ['member-a1', 1],
      ['lead-b', 0],
    ])
  })
  it('is empty without delegations and survives parent loops', () => {
    expect(buildDelegationRows('x', [meta('x'), meta('y', { parentSessionId: 'x' })])).toEqual([])
    const loop = [
      meta('a', { parentSessionId: 'b', delegation: delegation() }),
      meta('b', { parentSessionId: 'a', delegation: delegation() }),
      meta('self', { parentSessionId: 'self', delegation: delegation() }),
    ]
    expect(buildDelegationRows('a', loop).map(r => r.session.id)).toEqual(['b'])
    expect(buildDelegationRows('self', loop)).toEqual([])
  })
  it('compares rows by shown fields', () => {
    const a = buildDelegationRows('p', [meta('c', { parentSessionId: 'p', delegation: delegation(), preview: 'x' })])
    const b = buildDelegationRows('p', [meta('c', { parentSessionId: 'p', delegation: delegation(), preview: 'y' })])
    const c = buildDelegationRows('p', [meta('c', { parentSessionId: 'p', delegation: delegation({ status: 'delivered' }) })])
    const d = buildDelegationRows('p', [meta('c', { parentSessionId: 'p', delegation: delegation(), isProcessing: true })])
    const manual = buildDelegationRows('p', [meta('c', { parentSessionId: 'p', delegation: delegation({ childReportWait: 'manual' }) })])
    expect(sameDelegationRows(a, b)).toBe(true)
    expect(sameDelegationRows(a, c)).toBe(false)
    expect(sameDelegationRows(a, d)).toBe(false)
    expect(sameDelegationRows(a, manual)).toBe(false)
    expect(sameDelegationRows(a, [])).toBe(false)
  })
})

describe('delegation status', () => {
  it('maps delegation status and processing to what the row shows', () => {
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation(), isProcessing: true })).toBe('working')
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation(), isProcessing: false })).toBe('waiting')
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation({ status: 'delivered' }) })).toBe('delivered')
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation({ status: 'delivered' }), isProcessing: true })).toBe('working')
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation({ status: 'failed' }) })).toBe('failed')
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation({ status: 'stopped' }) })).toBe('stopped')
    expect(canStopDelegation({ delegation: delegation(), isProcessing: true })).toBe(true)
    // A running delegation that is idle ("waiting": a lead waiting on its members) can be stopped too
    expect(canStopDelegation({ delegation: delegation(), isProcessing: false })).toBe(true)
    expect(canStopDelegation({ delegation: delegation({ status: 'delivered' }), isProcessing: false })).toBe(false)
    expect(canStopDelegation({ delegation: delegation({ status: 'failed' }), isProcessing: false })).toBe(false)
    expect(canStopDelegation({ delegation: delegation({ status: 'stopped' }), isProcessing: false })).toBe(false)
    expect(canStopDelegation({ delegation: delegation({ status: 'delivered' }), isProcessing: true })).toBe(true)
  })
  it('counts and summarises', () => {
    const rows = [
      { delegation: delegation(), isProcessing: true },
      { delegation: delegation() },
      { delegation: delegation({ status: 'delivered' }) },
      { delegation: delegation({ status: 'delivered' }) },
      { delegation: delegation({ status: 'failed' }) },
    ].map((s, i) => ({ session: { ...meta(`s${i}`), ...s }, depth: 0 }))
    const counts = countDelegations(rows)
    expect(counts).toEqual({ needsApproval: 0, running: 2, done: 2, failed: 1, dismissed: 0, stopped: 0 })
    expect(summaryParts(counts)).toEqual([
      { key: 'running', count: 2 },
      { key: 'done', count: 2 },
      { key: 'failed', count: 1 },
    ])
  })
})

describe('delegations blocked on a prompt (#23)', () => {
  const pending = (...ids: string[]) => (id: string) => ids.includes(id)

  it('shows Needs approval instead of the spinner while an active delegation waits on a prompt', () => {
    const running = { id: 'c', delegation: delegation(), isProcessing: true }
    expect(delegationDisplayStatus(running, pending('c'))).toBe('needs-approval')
    expect(delegationDisplayStatus(running, pending('other'))).toBe('working')
    expect(delegationDisplayStatus(running)).toBe('working')
    // A follow-up turn of a delivered session can block too
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation({ status: 'delivered' }), isProcessing: true }, pending('c'))).toBe('needs-approval')
    // Defensive: a prompt with isProcessing not (yet) set still needs the user
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation(), isProcessing: false }, pending('c'))).toBe('needs-approval')
  })

  it('never overrides a finished delegation with a stale prompt entry', () => {
    for (const status of ['failed', 'stopped'] as const) {
      expect(delegationDisplayStatus({ id: 'c', delegation: delegation({ status }), isProcessing: false }, pending('c'))).toBe(status)
    }
    expect(delegationDisplayStatus({ id: 'c', delegation: delegation({ status: 'delivered' }), isProcessing: false }, pending('c'))).toBe('delivered')
  })

  it('counts blocked rows apart from running ones and lists them first', () => {
    const rows = [
      { delegation: delegation(), isProcessing: true },
      { delegation: delegation(), isProcessing: true },
      { delegation: delegation({ status: 'delivered' }) },
    ].map((s, i) => ({ session: { ...meta(`s${i}`), ...s }, depth: 0 }))
    const counts = countDelegations(rows, pending('s1'))
    expect(counts).toEqual({ needsApproval: 1, running: 1, done: 1, failed: 0, dismissed: 0, stopped: 0 })
    expect(activeDelegationCount(counts)).toBe(2)
    expect(summaryParts(counts)).toEqual([
      { key: 'needsApproval', count: 1 },
      { key: 'running', count: 1 },
      { key: 'done', count: 1 },
    ])
    // Without the prompt source, the same rows count as before
    expect(countDelegations(rows)).toEqual({ needsApproval: 0, running: 2, done: 1, failed: 0, dismissed: 0, stopped: 0 })
  })

  it('expands the strip when a row needs approval, unless the user collapsed it', () => {
    expect(stripExpanded(null, 5, { needsApproval: 0 })).toBe(false)
    expect(stripExpanded(null, 5, { needsApproval: 1 })).toBe(true)
    expect(stripExpanded(null, 2, { needsApproval: 0 })).toBe(true)
    expect(stripExpanded(false, 5, { needsApproval: 1 })).toBe(false)
    expect(stripExpanded(true, 5, { needsApproval: 0 })).toBe(true)
  })
})

describe('time formatting', () => {
  it('formats durations', () => {
    expect(formatDuration(-5)).toBe('0s')
    expect(formatDuration(12_400)).toBe('12s')
    expect(formatDuration(245_000)).toBe('4m 05s')
    expect(formatDuration(67 * 60_000)).toBe('1h 07m')
    expect(formatDuration(51 * 3_600_000)).toBe('2d 3h')
  })
  it('formats ages', () => {
    expect(formatAge(30_000)).toBeNull()
    expect(formatAge(4 * 60_000)).toBe('4m')
    expect(formatAge(3 * 3_600_000)).toBe('3h')
    expect(formatAge(49 * 3_600_000)).toBe('2d')
  })
  it('localizes the units', () => {
    expect(formatDuration(245_000, 'de')).toBe('4 Min. 05 Sek.')
    expect(formatDuration(245_000, 'zh-Hans')).toContain('分钟')
    expect(formatAge(4 * 60_000, 'de')).toBe('4 Min.')
    // An unusable locale tag falls back to the English short form instead of throwing
    expect(formatDuration(245_000, 'not a locale!')).toBe('4m 05s')
  })
})

describe('buildVisibleDelegationRows (project orchestrators, S9)', () => {
  const del = (status: SessionDelegation['status'], at: number): SessionDelegation =>
    ({ kind: 'team', status, title: 't', task: 't', startedAt: at, updatedAt: at })
  const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', ...extra })
  const sessions = [
    mk('orch', { projectId: 'p' }),
    mk('pub', { projectId: 'p', parentSessionId: 'orch', delegation: del('delivered', 1) }),
    mk('priv', { projectId: 'p', isPrivate: true, parentSessionId: 'orch', delegation: del('running', 2) }),
    mk('privChild', { projectId: 'p', parentSessionId: 'priv', delegation: del('running', 3) }),
  ]

  it('leaves private children (and what they delegated) out under a project orchestrator, even when unlocked', () => {
    const rows = buildVisibleDelegationRows('orch', sessions, new Set(['orch']))
    expect(rows.map(r => r.session.id)).toEqual(['pub'])
  })

  it('is unchanged for any other session', () => {
    const rows = buildVisibleDelegationRows('orch', sessions, new Set())
    expect(rows.map(r => r.session.id)).toEqual(['pub', 'priv', 'privChild'])
  })
})

describe('delegation index (strip rows without a per-strip scan)', () => {
  const del = (status: SessionDelegation['status'], at: number): SessionDelegation =>
    ({ kind: 'team', status, title: 't', task: 't', startedAt: at, updatedAt: at })
  const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', ...extra })

  it('indexes only delegated sessions by parent and builds the same rows as the scan', () => {
    const sessions = [
      mk('root'), mk('plain', { parentSessionId: 'root' }),
      mk('b', { parentSessionId: 'root', delegation: del('running', 2) }),
      mk('a', { parentSessionId: 'root', delegation: del('delivered', 1) }),
      mk('a1', { parentSessionId: 'a', delegation: del('running', 3) }),
      mk('self', { parentSessionId: 'self', delegation: del('running', 4) }),
    ]
    const index = indexDelegations(sessions)
    expect([...index.keys()].sort()).toEqual(['a', 'root'])
    const rows = buildDelegationRowsFromIndex('root', index)
    expect(rows.map(r => [r.session.id, r.depth])).toEqual([['a', 0], ['a1', 1], ['b', 0]])
  })

  it('treats an index of the very same session objects as unchanged, and a changed session as changed', () => {
    const child = mk('c', { parentSessionId: 'root', delegation: del('running', 1) })
    const other = mk('o')
    const first = indexDelegations([mk('root'), child, other])
    // A streamed delta in an ordinary session replaces only that session's object
    const second = indexDelegations([mk('root'), child, mk('o', { isProcessing: true })])
    expect(sameDelegationIndex(first, second)).toBe(true)
    // The delegated child itself changed
    const third = indexDelegations([mk('root'), { ...child, isProcessing: true }, other])
    expect(sameDelegationIndex(first, third)).toBe(false)
    // A new delegated child
    const fourth = indexDelegations([mk('root'), child, mk('d', { parentSessionId: 'root', delegation: del('running', 2) })])
    expect(sameDelegationIndex(first, fourth)).toBe(false)
  })

  it('leaves private sessions out under an orchestrator, with their own delegations', () => {
    const index = indexDelegations([
      mk('pub', { parentSessionId: 'orch', delegation: del('delivered', 1) }),
      mk('priv', { parentSessionId: 'orch', isPrivate: true, delegation: del('running', 2) }),
      mk('privChild', { parentSessionId: 'priv', delegation: del('running', 3) }),
    ])
    expect(buildDelegationRowsFromIndex('orch', index, true).map(r => r.session.id)).toEqual(['pub'])
    expect(buildDelegationRowsFromIndex('orch', index, false).map(r => r.session.id)).toEqual(['pub', 'priv', 'privChild'])
  })
})
