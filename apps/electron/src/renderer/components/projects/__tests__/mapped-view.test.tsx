import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../../../packages/shared/src/i18n/locales/en.json'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { rollupCost } from '@craft-agent/shared/teams/cost'
import { buildMappedTree, filterInactiveTeams } from '../mapped-tree'

// MappedView pulls in @craft-agent/ui (pdfjs worker via Vite's `?url`) and the app shell context.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))

let MappedTreeView: typeof import('../MappedView').MappedTreeView
let fitMapScale: typeof import('../MappedView').fitMapScale
beforeAll(async () => {
  ;({ MappedTreeView, fitMapScale } = await import('../MappedView'))
})

it('fits positive panes without a singular transform, including below manual zoom minimum', () => {
  const layout = { width: 1000, height: 500 }
  expect(fitMapScale({ width: 0, height: 0 }, layout)).toBe(1)
  expect(fitMapScale({ width: Infinity, height: Infinity }, layout)).toBe(1)
  expect(fitMapScale({ width: 10, height: 10 }, layout)).toBe(0.01)
  expect(fitMapScale({ width: 400, height: 100 }, layout)).toBe(0.2)
})

const H = 3_600_000
const NOW = 1_000 * H
const team = { slug: 'backend', name: 'Backend', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }, { id: 'dev', name: 'Dev', role: 'Engineer' }] } as unknown as AgentTeam
const del = (kind: SessionDelegation['kind'], status: SessionDelegation['status'], at: number, title = 'Build the API'): SessionDelegation =>
  ({ kind, status, title, task: 't', startedAt: at, updatedAt: at })
const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', projectId: 'p', ...extra })
const ORCH = mk('orch', { name: 'Atlas orchestrator' })

async function render(element: ReactElement): Promise<string> {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)
}

function view(sessions: SessionMeta[], opts: { showInactive?: boolean; hasPendingPrompt?: (id: string) => boolean; orientation?: 'horizontal' | 'vertical'; initialExpanded?: string[] } = {}) {
  const tree = buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: [team], hasPendingPrompt: opts.hasPendingPrompt })
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  return (
    <MappedTreeView
      tree={tree} visibleTeams={visible} hiddenTeams={hidden} showInactive={opts.showInactive ?? false}
      onShowInactiveChange={() => {}} orientation={opts.orientation ?? 'horizontal'} canToggleOrientation
      onOrientationChange={() => {}} now={NOW} onOpenSession={() => {}} initialExpanded={opts.initialExpanded}
    />
  )
}

const lead = (id: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: 'orch', team: { teamSlug: 'backend', profileId: 'lead' }, delegation: del('team', status, at), lastMessageAt: at, ...extra })

const WORKER_INFO = (workerId: string) => ({ teamSlug: 'backend', memberId: 'dev', workerId, connection: 'main', model: 'haiku-5-5', modeCeiling: 'ask' as const, sourceCeiling: [] })
const workerSession = (id: string, workerId: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: 'm', delegation: { ...del('worker', status, at, `Format ${workerId}`), worker: WORKER_INFO(workerId) }, lastMessageAt: at, ...extra })
const memberRow = mk('m', { parentSessionId: 'l', team: { teamSlug: 'backend', profileId: 'dev' }, delegation: del('member', 'running', NOW - 2 * H, 'Build the API'), isProcessing: true, lastMessageAt: NOW - 2 * H })

describe('MappedTreeView markup', () => {
  it('workers: a chip on the member, running worker nodes at level 4, idle ones only in the chip, cost with "n/a"', async () => {
    const rollup = rollupCost
    const usage = (costUsd: number, costUnknown?: true) => ({ tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 10, contextTokens: 0, costUsd, ...(costUnknown ? { costUnknown } : {}) } })
    const sessions = [
      lead('l', 'running', NOW - 3 * H, { isProcessing: true, ...usage(0.5) }),
      { ...memberRow, ...usage(1) },
      workerSession('w1', 'formatter', 'running', NOW - H, { isProcessing: true, ...usage(0.25) }),
      workerSession('w2', 'linker', 'delivered', NOW - 4 * H, usage(0.1)),
      workerSession('w3', 'sorter', 'delivered', NOW - 5 * H, usage(0, true)),
    ]
    const tree = buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: [team], rollup })
    const { visible, hidden } = filterInactiveTeams(tree, NOW)
    const html = await render(
      <MappedTreeView tree={tree} visibleTeams={visible} hiddenTeams={hidden} showInactive={false} onShowInactiveChange={() => {}}
        orientation="horizontal" canToggleOrientation onOrientationChange={() => {}} now={NOW} onOpenSession={() => {}} />,
    )
    // orchestrator, team, member, and the one running worker (idle workers draw no nodes)
    expect(html).toContain('data-key="member:backend#l:dev"')
    expect(html).toContain('data-key="worker:backend#l:dev:formatter"')
    expect(html).not.toContain('data-key="worker:backend#l:dev:linker"')
    expect((html.match(/role="treeitem"/g) ?? []).length).toBe(4)
    expect(html).toContain('aria-level="4"')
    // the chip is part of the member's accessible name, with the workers' share of the cost
    expect(html).toContain('Workers: 1 working · 2 idle')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('of which workers $0.35')
    // a worker with no price reads n/a, never $0
    expect(html).toContain('Worker Formatter, Dev')
    expect(html).toContain('title="Show idle workers"')
    // one connector per node
    expect((html.match(/data-edge=/g) ?? []).length).toBe(3)

    // with idle workers shown (the member's toggle), the recent ones draw nodes; the unpriced one says n/a
    const shown = await render(
      <MappedTreeView tree={tree} visibleTeams={visible} hiddenTeams={hidden} showInactive={false} onShowInactiveChange={() => {}}
        orientation="horizontal" canToggleOrientation onOrientationChange={() => {}} now={NOW} onOpenSession={() => {}} shownWorkers={['member:backend#l:dev']} />,
    )
    expect(shown).toContain('data-key="worker:backend#l:dev:sorter"')
    expect(shown).toContain('data-cost="unknown"')
    expect(shown).toContain('>n/a<')
    expect(shown).toContain('aria-expanded="true"')
  })

  it('more than six running workers: six nodes and one "+n more" node', async () => {
    const running = Array.from({ length: 8 }, (_, i) => workerSession(`w${i}`, `job-${i}`, 'running', NOW - (i + 1) * 60_000, { isProcessing: true }))
    const tree = buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, lead('l', 'running', NOW - 3 * H, { isProcessing: true }), memberRow, ...running], teams: [team] })
    const { visible, hidden } = filterInactiveTeams(tree, NOW)
    const html = await render(
      <MappedTreeView tree={tree} visibleTeams={visible} hiddenTeams={hidden} showInactive={false} onShowInactiveChange={() => {}}
        orientation="vertical" canToggleOrientation onOrientationChange={() => {}} now={NOW} onOpenSession={() => {}} />,
    )
    expect((html.match(/data-key="worker:backend#l:dev:/g) ?? []).length).toBe(6)
    expect(html).toContain('data-key="workermore:backend#l:dev"')
    expect(html).toContain('+2 more')
    expect(html).toContain('2 more running workers of Dev, open the worker list')
  })

  it('concurrent assignments of one team are two nodes with their own task, badge and label', async () => {
    const html = await render(view([
      lead('l1', 'running', NOW - 3 * H, { isProcessing: true, delegation: del('team', 'running', NOW - 3 * H, 'Build the API') }),
      lead('l2', 'running', NOW - H, { isProcessing: true, delegation: del('team', 'running', NOW - H, 'Fix the login') }),
      mk('m2', { parentSessionId: 'l2', team: { teamSlug: 'backend', profileId: 'dev' }, delegation: del('member', 'running', NOW - H, 'Write tests'), isProcessing: true, lastMessageAt: NOW - H }),
    ]))
    // orchestrator + two team nodes + the member of the second assignment
    expect((html.match(/role="treeitem"/g) ?? []).length).toBe(4)
    expect(html).toContain('data-key="team:backend#l1"')
    expect(html).toContain('data-key="team:backend#l2"')
    expect(html).toContain('data-key="member:backend#l2:dev"')
    expect(html).not.toContain('data-key="member:backend#l1:dev"')
    expect((html.match(/data-testid="mapped-assignment-badge"/g) ?? []).length).toBe(2)
    expect(html).toContain('>1/2</span>')
    expect(html).toContain('>2/2</span>')
    expect(html).toContain('Backend team, assignment 1 of 2, Working: Build the API')
    expect(html).toContain('Backend team, assignment 2 of 2, Working: Fix the login')
    // the member group of the second assignment hangs under its own node
    expect(html).toContain('aria-owns="mapped-members-backend#l2"')
    expect(html).toContain('id="mapped-members-backend#l2"')
    // one connector per node (orchestrator → 2 teams, → 1 member)
    expect((html.match(/data-edge=/g) ?? []).length).toBe(3)
    // a single assignment shows no badge
    const single = await render(view([lead('l1', 'running', NOW - H, { isProcessing: true })]))
    expect(single).not.toContain('mapped-assignment-badge')
  })

  it('is an ARIA tree with one tab stop, levels, labelled nodes and live regions', async () => {
    const html = await render(view([
      lead('l1', 'running', NOW - H, { isProcessing: true }),
      mk('m1', { parentSessionId: 'l1', team: { teamSlug: 'backend', profileId: 'dev' }, delegation: del('member', 'running', NOW - H, 'Write tests'), isProcessing: true, lastMessageAt: NOW - H }),
    ]))
    expect(html).toContain('role="tree"')
    expect(html).toContain('aria-label="Project map: orchestrator, teams and members"')
    expect((html.match(/role="treeitem"/g) ?? []).length).toBe(3)
    expect(html).toContain('aria-level="1"')
    expect(html).toContain('aria-level="2"')
    expect(html).toContain('aria-level="3"')
    // roving tabindex: exactly one treeitem is a tab stop
    expect((html.match(/role="treeitem"[^>]*tabindex="0"|tabindex="0"[^>]*role="treeitem"/g) ?? []).length).toBe(1)
    expect(html).toContain('Backend team, Working: Build the API, last active 1h ago')
    expect(html).toContain('Dev, member of Backend, Working: Write tests')
    // one polite live region and one alert region (the spinner's own status role sits in an aria-hidden wrapper)
    expect((html.match(/aria-live="polite"/g) ?? []).length).toBe(1)
    expect(html).toContain('aria-hidden="true" class="inline-flex"><span class="spinner')
    expect((html.match(/role="alert"/g) ?? []).length).toBe(1)
    // state is icon + text, never colour alone
    expect(html).toContain('Working</span>')
  })

  it('renders child-authored text as plain text, not markup', async () => {
    const evil = '<img src=x onerror=alert(1)> **bold**'
    const html = await render(view([lead('l1', 'running', NOW - H, { isProcessing: true, delegation: del('team', 'running', NOW - H, evil) })]))
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; **bold**')
  })

  it('S9: a private child never appears, with or without Private unlocked', async () => {
    const html = await render(view([
      lead('priv', 'running', NOW - H, { isPrivate: true, isProcessing: true, delegation: del('team', 'running', NOW - H, 'Secret plan') }),
    ]))
    expect(html).not.toContain('Secret plan')
    expect(html).toContain('No teams used yet')
  })

  it('shows "needs your input" for a hidden session waiting on a prompt', async () => {
    const html = await render(view([lead('l1', 'running', NOW - H, { isProcessing: true })], { hasPendingPrompt: id => id === 'l1' }))
    expect(html).toContain('Needs your input')
  })

  it('24h rule: an idle team is left out with a "Show N inactive teams" footer, and dimmed when shown', async () => {
    const old = lead('old', 'delivered', NOW - 30 * H)
    const collapsed = await render(view([old]))
    expect(collapsed).not.toContain('Backend team')
    expect(collapsed).toContain('Show 1 inactive team')
    const shown = await render(view([old], { showInactive: true }))
    expect(shown).toContain('Backend team')
    expect(shown).toContain('opacity-60')
    expect(shown).toContain('Hide inactive teams')
  })

  it('vertical orientation is exposed on the tree', async () => {
    expect(await render(view([], { orientation: 'vertical' }))).toContain('aria-orientation="vertical"')
  })
})

const member = (id: string, parent: string, profile: string, status: SessionDelegation['status'], at: number, title: string, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: parent, team: { teamSlug: 'backend', profileId: profile }, delegation: del('member', status, at, title), lastMessageAt: at, ...extra })

const attr = (html: string, name: string) => [...html.matchAll(new RegExp(`${name}="([^"]*)"`, 'g'))].map(m => m[1]!)

describe('MappedTreeView node-link layout', () => {
  const sessions = () => [
    lead('l1', 'running', NOW - H, { isProcessing: true }),
    member('m1', 'l1', 'dev', 'running', NOW - H, 'Write tests', { isProcessing: true }),
    member('m0', 'l1', 'dev', 'delivered', NOW - 3 * H, 'Earlier task'),
  ]

  it('draws one aria-hidden connector per parent→child edge, under the tree', async () => {
    const html = await render(view(sessions()))
    const svg = /<svg[^>]*data-testid="mapped-edges"[^>]*>/.exec(html)![0]
    expect(svg).toContain('aria-hidden="true"')
    expect(svg).toContain('focusable="false"')
    // orchestrator → team, team → member
    expect(attr(html, 'data-edge').sort()).toEqual(['member:backend#l1:dev', 'team:backend#l1'])
    const edgesSvg = /<svg[^>]*data-testid="mapped-edges".*?<\/svg>/s.exec(html)![0]
    const paths = attr(edgesSvg, ' d')
    expect(paths.length).toBeGreaterThanOrEqual(2)
    for (const d of paths) expect(d).toMatch(/^M [\d. -]+ [LQ]/)
  })

  it('positions every card absolutely from the layout, in both orientations', async () => {
    for (const orientation of ['horizontal', 'vertical'] as const) {
      const html = await render(view(sessions(), { orientation }))
      const styles = attr(html, 'style').filter(x => x.includes('position:absolute'))
      expect(styles).toHaveLength(3)
      expect(new Set(styles).size).toBe(3)
      // horizontal: the team sits to the right of the orchestrator; vertical: below it
      const left = (x: string) => Number(/left:([\d.]+)px/.exec(x)![1])
      const top = (x: string) => Number(/top:([\d.]+)px/.exec(x)![1])
      if (orientation === 'horizontal') expect(left(styles[1]!)).toBeGreaterThan(left(styles[0]!))
      else expect(top(styles[1]!)).toBeGreaterThan(top(styles[0]!))
    }
  })

  it('animates and accents only the connectors of working branches', async () => {
    const working = await render(view(sessions()))
    expect((working.match(/data-active="true"/g) ?? []).length).toBe(2) // team + its working member
    expect(working).toContain('<animate attributeName="stroke-dashoffset"')
    expect(working).toContain('stroke-accent')

    const idle = await render(view([lead('l1', 'delivered', NOW - H)]))
    expect(idle).not.toContain('data-active')
    expect(idle).not.toContain('<animate')
    expect(idle).toContain('stroke-foreground/30')
  })

  it('an idle member under a working team gets a quiet connector, the team and the working member are accented', async () => {
    const html = await render(view([
      lead('l1', 'running', NOW - H, { isProcessing: true }),
      member('m1', 'l1', 'dev', 'delivered', NOW - 2 * H, 'Old'),
    ]))
    const active = [...html.matchAll(/data-edge="([^"]+)" data-active="true"/g)].map(m => m[1])
    expect(active).toEqual(['team:backend#l1'])
    expect(html).toContain('data-edge="member:backend#l1:dev" fill="none"')
  })

  it('keeps the history collapsed by default behind an expandable toggle with the task count', async () => {
    const html = await render(view(sessions()))
    expect(html).toContain('aria-label="Show recent tasks (1)"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).not.toContain('Earlier task')
  })

  it('an expanded card lists its recent tasks and is taller than a collapsed one', async () => {
    const collapsed = await render(view(sessions()))
    const open = await render(view(sessions(), { initialExpanded: ['member:backend#l1:dev'] }))
    expect(open).toContain('Earlier task')
    expect(open).toContain('aria-label="Hide recent tasks"')
    expect(open).toContain('aria-label="Earlier task, Idle"')
    const heights = (html: string) => attr(html, 'style').filter(x => x.includes('position:absolute')).map(x => Number(/height:([\d.]+)px/.exec(x)![1]))
    expect(Math.max(...heights(open))).toBeGreaterThan(Math.max(...heights(collapsed)))
  })

  it('has zoom out / reset / in / fit controls and the orientation toggle, all labelled', async () => {
    const html = await render(view(sessions()))
    for (const label of ['Zoom out', 'Reset zoom to 100%', 'Zoom in', 'Fit to view', 'Vertical layout']) expect(html).toContain(`aria-label="${label}"`)
    expect(html).toContain('>100%</button>')
  })

  it('shows the no-teams hint under a lone orchestrator, without a group', async () => {
    const html = await render(view([]))
    expect(html).toContain('No teams used yet')
    expect(html).not.toContain('role="group" class="m-0 list-none p-0"')
    expect(html).not.toContain('aria-owns')
  })
})

describe('MappedTreeView finished assignments', () => {
  const done = (id: string, at: number, title: string, extra: Partial<SessionMeta> = {}) =>
    lead(id, 'delivered', at, { delegation: del('team', 'delivered', at, title), ...extra })

  it('a delivered assignment stays its own node: "Delivered" with a done icon, its task, muted', async () => {
    const html = await render(view([
      lead('l1', 'running', NOW - H, { isProcessing: true, delegation: del('team', 'running', NOW - H, 'Fix the login') }),
      done('l0', NOW - 5 * H, 'Ship the API'),
    ]))
    expect((html.match(/data-key="team:/g) ?? []).length).toBe(2)
    expect(html).toContain('Backend team, assignment 1 of 2, Delivered: Ship the API, last active 5h ago')
    expect(html).toContain('Backend team, assignment 2 of 2, Working: Fix the login')
    // the state text, the done icon and the task on the card
    expect(html).toContain('Delivered</span>')
    expect(html).toContain('lucide-circle-check')
    expect(html).toContain('>Ship the API</p>')
    expect((html.match(/Idle<\/span>/g) ?? []).length).toBe(1) // the orchestrator's own state only
    // muted: the finished card only
    expect((html.match(/data-finished="true"/g) ?? []).length).toBe(1)
    expect(/data-key="team:backend#l0"[^>]*data-finished="true"/.test(html)).toBe(true)
    expect(html).toContain('opacity-75')
    // the working branch is still the only accented connector
    expect(attr(html, 'data-edge').length).toBe(2)
    expect((html.match(/data-active="true"/g) ?? []).length).toBe(1)
  })

  it('failed and awaiting-review nodes keep their state, icon and normal weight (not muted)', async () => {
    const html = await render(view([
      lead('f', 'failed', NOW - 30 * H, { delegation: { ...del('team', 'failed', NOW - 30 * H, 'Run suite'), summary: 'tests red' } }),
      done('r', NOW - 30 * H, 'Review me', { sessionStatus: 'needs-review' }),
    ]))
    expect(html).toContain('Failed</span>')
    expect(html).toContain('>tests red</p>')
    expect(html).toContain('Needs review</span>')
    expect(html).toContain('>Review me</p>')
    expect(html).not.toContain('data-finished')
    expect(html).not.toContain('Delivered')
    expect(html).not.toContain('lucide-circle-check')
  })

  it('the 24h rule hides one old delivered node while a newer one of the same team stays; shown again it has no badge', async () => {
    const sessions = [done('old', NOW - 30 * H, 'Old chore'), done('new', NOW - 2 * H, 'New chore')]
    const html = await render(view(sessions))
    expect(html).toContain('New chore')
    expect(html).not.toContain('Old chore')
    expect(html).toContain('Show 1 inactive team')
    expect(html).not.toContain('mapped-assignment-badge') // one visible node: no badge
    const shown = await render(view(sessions, { showInactive: true }))
    expect(shown).toContain('Old chore')
    expect(shown).not.toContain('mapped-assignment-badge') // a hidden node gets none
    expect(shown).toContain('opacity-60') // the hidden one stays dimmed
  })
})

describe('announcementText', () => {
  it('says "Delivered" for a node that delivered, not "Idle"', async () => {
    const { announcementText } = await import('../MappedView')
    const i18n = createInstance()
    await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
    const t = i18n.t.bind(i18n)
    expect(announcementText({ name: 'Backend', state: 'idle', outcome: 'delivered', assignment: { index: 1, total: 2 } }, t)).toBe('Backend, assignment 1 of 2: Delivered')
    expect(announcementText({ name: 'Backend', state: 'idle' }, t)).toBe('Backend: Idle')
  })

  it('names the assignment of a concurrent team node and leaves other nodes as they were', async () => {
    const { announcementText } = await import('../MappedView')
    const i18n = createInstance()
    await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
    const t = i18n.t.bind(i18n)
    expect(announcementText({ name: 'Backend', state: 'working', assignment: { index: 2, total: 2 } }, t)).toBe('Backend, assignment 2 of 2: Working')
    expect(announcementText({ name: 'Backend', state: 'working' }, t)).toBe('Backend: Working')
    expect(announcementText({ name: 'Dev', state: 'failed' }, t)).toBe('Dev: Failed')
  })
})
