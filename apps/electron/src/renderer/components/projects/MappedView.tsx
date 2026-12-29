/**
 * MappedView: the project map of an orchestration project — orchestrator → teams → members, drawn
 * as a node-link tree, with each node's state, current task and recent tasks
 * (docs/design/project-orchestration.md §8).
 *
 * - Derived client-side from session metas (`buildMappedTree`): one node per assignment (team lead
 *   session) that keeps its final state (failed, needs review, stopped, "Delivered") and its task,
 *   shown muted once finished. A node idle for 24h drops out (`filterInactiveTeams`, per node,
 *   re-evaluated every minute; "Show N inactive teams" brings them back). A team with several
 *   visible nodes numbers them `n/N` in start order.
 * - Hand-rolled tidy-tree layout (`mapped-layout.ts`, no graph library): HTML cards positioned
 *   absolutely on a canvas, connectors drawn as an `aria-hidden` SVG underneath. Horizontal
 *   (left → right) by default, vertical (top-down) on narrow panes; a user choice remembered per
 *   project. Wide trees scroll; zoom out / in / fit / 100% controls scale the canvas.
 * - Card heights are computed, not measured (`mappedNodeHeight`): the recent-task history is
 *   collapsed by default and, when expanded, the layout makes room for the taller card.
 * - Connectors into a working node (and so every ancestor's) are accent-coloured with a flowing
 *   dash; the animation stops under `prefers-reduced-motion`.
 * - ARIA tree: role=tree/treeitem, one tab stop (roving), arrow keys / Home / End / Enter, a polite
 *   live region for state changes and an alert region for failures.
 * - Child-authored text (titles, summaries) is rendered as plain React text, never as markdown/HTML.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useAtom, useAtomValue } from 'jotai'
import {
  AlertTriangle, Bot, CheckCircle2, ChevronDown, Circle, CircleSlash, Columns3, Flag, Hand, History, Maximize, Network, Rows3, X, ZoomIn, ZoomOut,
} from 'lucide-react'
import { Spinner } from '@craft-agent/ui'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { mappedWorkersShownAtom } from '@/atoms/mapped-workers'
import { useTeams } from '@/atoms/teams'
import { useAppShellContext } from '@/context/AppShellContext'
import { orchestratorSessionName } from '@craft-agent/shared/projects/orchestrator-name'
import { navigate, routes } from '@/lib/navigate'
import * as storage from '@/lib/local-storage'
import { cn } from '@/lib/utils'
import { formatAge } from '../teams/chat/team-chat-helpers'
import { rollupCost } from '@craft-agent/shared/teams/cost'
import {
  buildMappedTree, costDisplay, displayTier, filterInactiveTeams, isBranchActive, snapshotStates, stateChanges, mappedVisibleWorkers, type StateChange,
  type CostDisplay, type MappedCost, type MappedNodeState, type MappedTask, type MappedTeamNode, type MappedTree,
  type VisibleWorkers, type WorkerSummary,
} from './mapped-tree'
import {
  layoutTree, mappedLayoutInput, mappedMemberId, mappedTeamId, mappedWorkerId, mappedWorkerMoreId, hasExtraRow,
  MAPPED_HISTORY_HEADER, MAPPED_HISTORY_MORE, MAPPED_HISTORY_PAD, MAPPED_HISTORY_ROW, MAPPED_ORCHESTRATOR_ID,
  type PositionedNode,
} from './mapped-layout'
import { mappedTreeItems, treeKeyNav } from './tree-keynav'

export type MappedOrientation = 'horizontal' | 'vertical'

/** Below this container width the tree is always vertical (reflow); above it, horizontal unless the user chose otherwise. */
export const MAPPED_VERTICAL_BELOW_PX = 700

const SIBLING_GAP = 20
const LEVEL_GAP = 64
const CANVAS_PADDING = 16
const ZOOM_STEP = 0.1
const ZOOM_MIN = 0.4
const ZOOM_MAX = 1.5

export const STATE_KEY: Record<MappedNodeState, string> = {
  'needs-input': 'mappedView.state.needsInput',
  working: 'mappedView.state.working',
  failed: 'mappedView.state.failed',
  'failed-dismissed': 'mappedView.state.failedDismissed',
  'needs-review': 'mappedView.state.needsReview',
  stopped: 'mappedView.state.stopped',
  idle: 'mappedView.state.idle',
}

/** i18n key of a node's state text: an idle node that delivered reads "Delivered". */
export function stateKeyOf(node: { state: MappedNodeState; outcome?: 'delivered' }): string {
  return node.outcome === 'delivered' && node.state === 'idle' ? 'mappedView.state.delivered' : STATE_KEY[node.state]
}

export const STATE_TONE: Record<MappedNodeState, string> = {
  'needs-input': 'text-info',
  working: 'text-accent',
  failed: 'text-destructive',
  'failed-dismissed': 'text-tertiary',
  'needs-review': 'text-info',
  stopped: 'text-tertiary',
  idle: 'text-tertiary',
}

/** Card border by state, so a branch's status is also visible at a glance (the chip carries the text). */
const STATE_BORDER: Record<MappedNodeState, string> = {
  'needs-input': 'border-info/60',
  working: 'border-accent/60',
  failed: 'border-destructive/60',
  'failed-dismissed': 'border-subtle',
  'needs-review': 'border-info/60',
  stopped: 'border-subtle',
  idle: 'border-subtle',
}

export function StateGlyph({ state, outcome }: { state: MappedNodeState; outcome?: 'delivered' }) {
  if (outcome === 'delivered' && state === 'idle') return <CheckCircle2 aria-hidden="true" className="size-3" />
  switch (state) {
    // The spinner announces itself as a status; the state text next to it already says "Working"
    case 'working': return <span aria-hidden="true" className="inline-flex"><Spinner className="size-3 motion-reduce:animate-none" /></span>
    case 'needs-input': return <Hand aria-hidden="true" className="size-3" />
    case 'needs-review': return <Flag aria-hidden="true" className="size-3" />
    case 'failed':
    case 'failed-dismissed': return <AlertTriangle aria-hidden="true" className="size-3" />
    case 'stopped': return <CircleSlash aria-hidden="true" className="size-3" />
    default: return <Circle aria-hidden="true" className="size-3" />
  }
}

/** Icon + text, never colour alone. */
function StateChip({ state, outcome, label }: { state: MappedNodeState; outcome?: 'delivered'; label: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 text-label-sm font-medium', STATE_TONE[state])}>
      <StateGlyph state={state} outcome={outcome} />
      <span>{label}</span>
    </span>
  )
}

function useNow(intervalMs: number): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

function useContainerWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = React.useState(Number.POSITIVE_INFINITY)
  React.useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    setWidth(el.clientWidth || Number.POSITIVE_INFINITY)
    const observer = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width
      if (w !== undefined) setWidth(w)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref])
  return width
}

/** Width and height of an element (Infinity until measured, e.g. on the server or in a test). */
export function fitMapScale(pane: { width: number; height: number }, layout: { width: number; height: number }): number {
  const fit = Math.min(1, pane.width / layout.width, pane.height / layout.height)
  return Number.isFinite(fit) && fit > 0 ? fit : 1
}

function useElementSize(ref: React.RefObject<HTMLElement | null>): { width: number; height: number } {
  const [size, setSize] = React.useState({ width: Number.POSITIVE_INFINITY, height: Number.POSITIVE_INFINITY })
  React.useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const css = getComputedStyle(el)
      const width = el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
      const height = el.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)
      if (width > 0 && height > 0) setSize({ width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref])
  return size
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = React.useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  )
  React.useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(query.matches)
    onChange()
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return reduced
}

// ── Presentational tree ──────────────────────────────────────────────────────

export interface MappedTreeViewProps {
  tree: MappedTree
  visibleTeams: MappedTeamNode[]
  hiddenTeams: MappedTeamNode[]
  showInactive: boolean
  onShowInactiveChange: (show: boolean) => void
  orientation: MappedOrientation
  /** The orientation toggle is hidden when the pane is too narrow for horizontal */
  canToggleOrientation: boolean
  onOrientationChange: (next: MappedOrientation) => void
  now: number
  onOpenSession: (sessionId: string) => void
  /** Escape inside the tree: return focus to the Chat/Map toggle */
  onEscape?: () => void
  /** Polite live-region text (state changes) and assertive text (failures) */
  announcement?: string
  alert?: string
  /** Node ids (`orchestrator`, `team:<node key>`, `member:<node key>:<member>`) whose history starts open; fixtures and tests */
  initialExpanded?: readonly string[]
  /** Starting zoom: 'fit' or a scale (default 1); fixtures and tests */
  initialZoom?: 'fit' | number
  /** Member node ids (`member:<team>:<key>`) whose idle workers are drawn; the container persists this per project */
  shownWorkers?: readonly string[]
  onShownWorkersChange?: (ids: string[]) => void
  /** The "+n more" node: open the member's worker list (team settings) */
  onOpenWorkerList?: () => void
  /** "Dismiss failed status" on a failed card (the session's failure may not be a failure of the work) */
  onDismissFailed?: (sessionId: string) => void
}

type Zoom = 'fit' | number

export function MappedTreeView(props: MappedTreeViewProps) {
  const { tree, visibleTeams, hiddenTeams, showInactive, orientation, now, onOpenSession } = props
  const { t } = useTranslation()
  const horizontal = orientation === 'horizontal'
  const shownTeams = React.useMemo(
    () => (showInactive ? [...visibleTeams, ...hiddenTeams] : visibleTeams),
    [showInactive, visibleTeams, hiddenTeams],
  )
  const hiddenKeys = React.useMemo(() => new Set(hiddenTeams.map(h => h.key)), [hiddenTeams])

  // Which members also draw their idle workers (the chevron on the member card), kept per project
  const [localWorkersShown, setLocalWorkersShown] = React.useState(() => new Set(props.shownWorkers ?? []))
  const onShownWorkersChange = props.onShownWorkersChange
  const controlledWorkers = onShownWorkersChange ? props.shownWorkers : undefined
  const workersShown = React.useMemo(() => controlledWorkers ? new Set(controlledWorkers) : localWorkersShown, [controlledWorkers, localWorkersShown])
  const toggleWorkersShown = React.useCallback((id: string) => {
    const next = new Set(workersShown)
    if (!next.delete(id)) next.add(id)
    if (!controlledWorkers) setLocalWorkersShown(next)
    onShownWorkersChange?.([...next])
  }, [controlledWorkers, onShownWorkersChange, workersShown])
  // Worker nodes drawn under each member (collapse rules), by member layout id
  const drawn = React.useMemo(() => {
    const out = new Map<string, VisibleWorkers>()
    for (const team of shownTeams) {
      for (const m of team.members) {
        const id = mappedMemberId(team.key, m.key)
        out.set(id, mappedVisibleWorkers(team, m, workersShown, now))
      }
    }
    return out
  }, [shownTeams, workersShown, now])

  const items = React.useMemo(() => mappedTreeItems(shownTeams, MAPPED_ORCHESTRATOR_ID, drawn), [shownTeams, drawn])
  const [focusKey, setFocusKey] = React.useState(MAPPED_ORCHESTRATOR_ID)
  const refs = React.useRef(new Map<string, HTMLElement>())
  const activeKey = items.some(i => i.key === focusKey) ? focusKey : MAPPED_ORCHESTRATOR_ID

  // History panels: closed by default. Opening one makes that card taller and the layout re-flows.
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set(props.initialExpanded ?? []))
  const toggleExpanded = React.useCallback((id: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }, [])

  const layout = React.useMemo(
    () => layoutTree(mappedLayoutInput(shownTeams, expanded, drawn), { orientation, siblingGap: SIBLING_GAP, levelGap: LEVEL_GAP, padding: CANVAS_PADDING }),
    [shownTeams, expanded, orientation, drawn],
  )
  const positions = React.useMemo(() => new Map(layout.nodes.map(n => [n.id, n])), [layout])

  // Connectors into a working branch: accent + flow. Edge id = id of the node it leads into.
  const activeEdges = React.useMemo(() => {
    const out = new Set<string>()
    for (const team of shownTeams) {
      if (isBranchActive(team)) out.add(mappedTeamId(team.key))
      for (const m of team.members) {
        if (isBranchActive(m)) out.add(mappedMemberId(team.key, m.key))
        for (const w of drawn.get(mappedMemberId(team.key, m.key))?.nodes ?? []) if (isBranchActive(w)) out.add(mappedWorkerId(team.key, m.key, w.key))
      }
    }
    return out
  }, [shownTeams, drawn])
  const dimmedEdges = React.useMemo(() => {
    const out = new Set<string>()
    for (const team of shownTeams) {
      if (!hiddenKeys.has(team.key)) continue
      out.add(mappedTeamId(team.key))
      for (const m of team.members) {
        const id = mappedMemberId(team.key, m.key)
        out.add(id)
        for (const w of drawn.get(id)?.nodes ?? []) out.add(mappedWorkerId(team.key, m.key, w.key))
        if ((drawn.get(id)?.moreRunning ?? 0) > 0) out.add(mappedWorkerMoreId(team.key, m.key))
      }
    }
    return out
  }, [shownTeams, hiddenKeys, drawn])
  const reducedMotion = usePrefersReducedMotion()

  // Zoom: fit-to-view tracks the pane; the buttons pick a fixed level
  const scrollRef = React.useRef<HTMLDivElement>(null)
  const paneSize = useElementSize(scrollRef)
  const [zoom, setZoom] = React.useState<Zoom>(props.initialZoom ?? 1)
  const scale = zoom === 'fit' ? fitMapScale(paneSize, layout) : zoom
  // Follow late layout changes until navigation; an explicit orientation switch resumes following.
  // Fit resets scroll and tracks the content box, even below the manual zoom minimum.
  const followingRoot = React.useRef(true)
  const root = positions.get(MAPPED_ORCHESTRATOR_ID)
  React.useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (zoom === 'fit') {
      el.scrollLeft = 0
      el.scrollTop = 0
    } else if (followingRoot.current && root) {
      el.scrollLeft = Math.max(0, (root.x + root.width / 2) * scale - el.clientWidth / 2 + 8)
      el.scrollTop = Math.max(0, (root.y + root.height / 2) * scale - el.clientHeight / 2)
    }
  }, [root, scale, paneSize.width, paneSize.height, zoom])
  const stopFollowing = () => { followingRoot.current = false }
  const zoomBy = (delta: number) => setZoom(Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale + delta)) * 100) / 100)

  // Session each tree item opens, by tree key (no parsing of the key: it may carry a `#lead-id` suffix)
  const sessionIds = React.useMemo(() => {
    const out = new Map<string, string | undefined>([[MAPPED_ORCHESTRATOR_ID, tree.orchestrator.sessionId]])
    for (const team of shownTeams) {
      out.set(mappedTeamId(team.key), team.latestSessionId)
      for (const m of team.members) {
        out.set(mappedMemberId(team.key, m.key), m.latestSessionId)
        for (const w of m.workers) out.set(mappedWorkerId(team.key, m.key, w.key), w.latestSessionId)
      }
    }
    return out
  }, [shownTeams, tree.orchestrator.sessionId])
  const sessionIdOf = (key: string): string | undefined => sessionIds.get(key)

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    // Only the treeitem itself reacts; its buttons keep native Enter/Space behaviour
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'treeitem') return
    const focusedKey = event.target.dataset.key
    // A member with workers: Right shows its idle workers, Left hides them (before the usual child/parent moves)
    const memberWithWorkers = focusedKey?.startsWith('member:') ? shownTeams.flatMap(tm => tm.members.map(m => ({ id: mappedMemberId(tm.key, m.key), m }))).find(x => x.id === focusedKey)?.m : undefined
    if (focusedKey && memberWithWorkers && memberWithWorkers.workers.length > 0) {
      const idleHidden = memberWithWorkers.workerSummary.idle > 0
      if (event.key === 'ArrowRight' && !workersShown.has(focusedKey) && idleHidden) { event.preventDefault(); toggleWorkersShown(focusedKey); return }
      if (event.key === 'ArrowLeft' && workersShown.has(focusedKey)) { event.preventDefault(); toggleWorkersShown(focusedKey); return }
    }
    if (focusedKey?.startsWith('workermore:') && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); props.onOpenWorkerList?.(); return }
    const result = treeKeyNav(items, focusedKey, event.key)
    if (result.type === 'none') return
    event.preventDefault()
    if (result.type === 'focus') {
      setFocusKey(result.key)
      refs.current.get(result.key)?.focus()
    } else if (result.type === 'activate') {
      const id = sessionIdOf(result.key)
      if (id) onOpenSession(id)
    } else {
      props.onEscape?.()
    }
  }

  const register = (key: string) => (el: HTMLElement | null) => {
    if (el) refs.current.set(key, el)
    else refs.current.delete(key)
  }

  const attention = tree.orchestrator.needsReview + tree.orchestrator.failed + tree.orchestrator.needsInput
  const orchestratorLabel = tree.orchestrator.name || t('mappedView.orchestrator')
  const percent = Math.round(scale * 100)
  const iconButton = 'inline-flex size-7 items-center justify-center rounded-md text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-40'

  const common = {
    now,
    register,
    onFocusKey: setFocusKey,
    onOpenSession,
    onToggleExpanded: toggleExpanded,
    onToggleWorkers: toggleWorkersShown,
    onOpenWorkerList: props.onOpenWorkerList,
    onDismissFailed: props.onDismissFailed,
  }
  const place = (id: string): PositionedNode => positions.get(id)!

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 px-4 py-2">
        <h2 className="min-w-0 flex-1 truncate text-copy font-medium text-foreground">{t('mappedView.title')}</h2>
        <div role="group" aria-label={t('mappedView.zoomGroup')} className="flex items-center">
          <button type="button" className={iconButton} onClick={() => zoomBy(-ZOOM_STEP)} disabled={scale <= ZOOM_MIN} aria-label={t('mappedView.zoomOut')} title={t('mappedView.zoomOut')}>
            <ZoomOut aria-hidden="true" className="size-4" />
          </button>
          <button
            type="button"
            className="inline-flex h-7 min-w-11 items-center justify-center rounded-md px-1 text-label-sm tabular-nums text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={() => setZoom(1)}
            aria-label={t('mappedView.zoomReset')}
            title={t('mappedView.zoomReset')}
          >
            {percent}%
          </button>
          <button type="button" className={iconButton} onClick={() => zoomBy(ZOOM_STEP)} disabled={scale >= ZOOM_MAX} aria-label={t('mappedView.zoomIn')} title={t('mappedView.zoomIn')}>
            <ZoomIn aria-hidden="true" className="size-4" />
          </button>
          <button type="button" className={iconButton} onClick={() => { setZoom('fit'); scrollRef.current?.scrollTo(0, 0) }} aria-pressed={zoom === 'fit'} aria-label={t('mappedView.zoomFit')} title={t('mappedView.zoomFit')}>
            <Maximize aria-hidden="true" className="size-4" />
          </button>
        </div>
        {props.canToggleOrientation && (
          <button
            type="button"
            className={iconButton}
            onClick={() => { followingRoot.current = true; props.onOrientationChange(horizontal ? 'vertical' : 'horizontal') }}
            aria-label={t(horizontal ? 'mappedView.layoutVertical' : 'mappedView.layoutHorizontal')}
            title={t(horizontal ? 'mappedView.layoutVertical' : 'mappedView.layoutHorizontal')}
          >
            {horizontal ? <Rows3 aria-hidden="true" className="size-4" /> : <Columns3 aria-hidden="true" className="size-4" />}
          </button>
        )}
      </div>

      {/* The pane scrolls (both axes) when the tree is wider or taller than it; zoom scales the canvas inside */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-auto px-2 pb-2" onWheel={stopFollowing} onTouchStart={stopFollowing} onPointerDown={stopFollowing} onKeyDown={stopFollowing} onFocusCapture={stopFollowing}>
        <div className="relative overflow-hidden" style={{ width: layout.width * scale, height: layout.height * scale }}>
          <div
            className="absolute left-0 top-0"
            style={{ width: layout.width, height: layout.height, transform: scale === 1 ? undefined : `scale(${scale})`, transformOrigin: '0 0' }}
          >
            <svg
              aria-hidden="true"
              focusable="false"
              width={layout.width}
              height={layout.height}
              className="pointer-events-none absolute left-0 top-0 overflow-visible"
              data-testid="mapped-edges"
            >
              {/* Quiet connectors first, so an accent trunk shared with a working sibling paints on top */}
              {layout.edges.filter(e => !activeEdges.has(e.id)).map(e => (
                <path key={e.id} d={e.d} data-edge={e.id} fill="none" strokeWidth={1.5} strokeLinecap="round" className={cn('stroke-foreground/30', dimmedEdges.has(e.id) && 'opacity-60')} />
              ))}
              {layout.edges.filter(e => activeEdges.has(e.id)).map(e => (
                <g key={e.id} data-edge={e.id} data-active="true">
                  <path d={e.d} fill="none" strokeWidth={4} strokeLinecap="round" className="stroke-accent opacity-20" />
                  <path d={e.d} fill="none" strokeWidth={2} strokeLinecap="round" strokeDasharray="6 6" className="stroke-accent">
                    {!reducedMotion && <animate attributeName="stroke-dashoffset" from="12" to="0" dur="0.8s" repeatCount="indefinite" />}
                  </path>
                </g>
              ))}
            </svg>

            <ul
              role="tree"
              aria-label={t('mappedView.treeLabel')}
              aria-orientation={horizontal ? 'horizontal' : 'vertical'}
              className="m-0 list-none p-0"
              onKeyDown={onKeyDown}
            >
              <li role="none">
                <NodeCard
                  {...common}
                  pos={place(MAPPED_ORCHESTRATOR_ID)}
                  name={orchestratorLabel}
                  icon={<Network aria-hidden="true" className="size-4 shrink-0 text-tertiary" />}
                  state={tree.orchestrator.state}
                  line={{ text: t('mappedView.summary', { working: tree.orchestrator.teamsWorking, attention }) }}
                  recent={[]}
                  moreTasks={0}
                  accessibleName={`${orchestratorLabel}, ${t(STATE_KEY[tree.orchestrator.state])}`}
                  treeKey={MAPPED_ORCHESTRATOR_ID}
                  level={1}
                  ownsId={shownTeams.length > 0 ? 'mapped-teams' : undefined}
                  ownsExpanded={shownTeams.length > 0}
                  focused={activeKey === MAPPED_ORCHESTRATOR_ID}
                  open={false}
                  sessionId={tree.orchestrator.sessionId}
                />

                {shownTeams.length > 0 && (
                  <ul id="mapped-teams" role="group" className="m-0 list-none p-0">
                    {shownTeams.map(team => (
                      <TeamBranch
                        key={team.key}
                        {...common}
                        team={team}
                        dimmed={hiddenKeys.has(team.key)}
                        activeKey={activeKey}
                        expanded={expanded}
                        workersShown={workersShown}
                        drawn={drawn}
                        place={place}
                      />
                    ))}
                  </ul>
                )}
              </li>
            </ul>
          </div>
        </div>
        {shownTeams.length === 0 && (
          <p className="mt-3 max-w-sm px-2 text-label text-tertiary">{t('mappedView.noTeams')}</p>
        )}
      </div>

      {hiddenTeams.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 px-4 py-2 text-label-sm text-tertiary">
          <button
            type="button"
            className="rounded-md px-2 py-1 text-secondary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            aria-pressed={showInactive}
            onClick={() => props.onShowInactiveChange(!showInactive)}
          >
            {showInactive ? t('mappedView.hideInactive') : t('mappedView.showInactive', { count: hiddenTeams.length })}
          </button>
          <span>{t('mappedView.inactiveNote')}</span>
        </div>
      )}

      <div role="status" aria-live="polite" className="sr-only">{props.announcement}</div>
      <div role="alert" className="sr-only">{props.alert}</div>
    </div>
  )
}

interface CardCommon {
  now: number
  register: (key: string) => (el: HTMLElement | null) => void
  onFocusKey: (key: string) => void
  onOpenSession: (id: string) => void
  onToggleExpanded: (id: string) => void
  /** Toggle drawing a member's idle workers */
  onToggleWorkers: (memberId: string) => void
  onOpenWorkerList?: () => void
  onDismissFailed?: (sessionId: string) => void
}

function TeamBranch(props: CardCommon & {
  team: MappedTeamNode
  dimmed: boolean
  activeKey: string
  expanded: ReadonlySet<string>
  workersShown: ReadonlySet<string>
  drawn: ReadonlyMap<string, VisibleWorkers>
  place: (id: string) => PositionedNode
}) {
  const { team, expanded, place } = props
  const { t } = useTranslation()
  const key = mappedTeamId(team.key)
  const groupId = `mapped-members-${team.key || 'direct'}`
  const name = team.unassigned ? t('mappedView.unassignedTeam') : team.name
  // A team's assignments look alike (same name): say which one this is
  const teamLabel = team.assignment
    ? t('mappedView.assignmentOf', { name: t('mappedView.teamLabel', { name }), ...team.assignment })
    : t('mappedView.teamLabel', { name })
  const common = {
    now: props.now, register: props.register, onFocusKey: props.onFocusKey, onOpenSession: props.onOpenSession,
    onToggleExpanded: props.onToggleExpanded, onToggleWorkers: props.onToggleWorkers, onOpenWorkerList: props.onOpenWorkerList,
    onDismissFailed: props.onDismissFailed,
  }
  const finished = displayTier(team) === 2
  const sessionLine = (n: Parameters<typeof cardLine>[0], quiet = false) => cardLine(n, props.now, t, quiet)
  return (
    <li role="none">
      <NodeCard
        {...common}
        pos={place(key)}
        name={name}
        icon={team.icon ? <span aria-hidden="true" className="shrink-0 text-label">{team.icon}</span> : undefined}
        state={team.state}
        outcome={team.outcome}
        finished={finished}
        line={sessionLine(team, finished)}
        recent={team.recent}
        moreTasks={team.moreTasks}
        assignment={team.assignment}
        accessibleName={nodeAccessibleName(teamLabel, team, props.now, t, team.cost)}
        cost={team.cost}
        treeKey={key}
        level={2}
        ownsId={team.members.length > 0 ? groupId : undefined}
        ownsExpanded={team.members.length > 0 ? true : undefined}
        focused={props.activeKey === key}
        open={expanded.has(key)}
        dimmed={props.dimmed}
        sessionId={team.latestSessionId}
        dismissSessionId={team.dismissSessionId}
      />
      {team.members.length > 0 && (
        <ul id={groupId} role="group" className="m-0 list-none p-0">
          {team.members.map(member => {
            const mkey = mappedMemberId(team.key, member.key)
            const d = props.drawn.get(mkey)
            const hasWorkers = member.workers.length > 0
            const workersGroupId = `mapped-workers-${(team.key || 'direct').replace(/[^a-zA-Z0-9_-]/g, '-')}-${member.key.replace(/[^a-zA-Z0-9_-]/g, '-')}`
            const drawnCount = (d?.nodes.length ?? 0) + ((d?.moreRunning ?? 0) > 0 ? 1 : 0)
            const showAll = props.workersShown.has(mkey)
            return (
              <li role="none" key={member.key}>
                <NodeCard
                  {...common}
                  pos={place(mkey)}
                  name={member.name}
                  role={member.role}
                  icon={member.icon ? <span aria-hidden="true" className="shrink-0 text-label">{member.icon}</span> : undefined}
                  state={member.state}
                  line={sessionLine(member)}
                  recent={member.recent}
                  moreTasks={member.moreTasks}
                  accessibleName={nodeAccessibleName(t('mappedView.memberOf', { name: member.name, team: name }), member, props.now, t, member.cost, hasWorkers ? member.workerSummary : undefined)}
                  cost={member.cost}
                  workerChip={hasWorkers ? { summary: member.workerSummary, showAll, canShowMore: member.workerSummary.idle > 0 || showAll } : undefined}
                  treeKey={mkey}
                  level={3}
                  ownsId={drawnCount > 0 ? workersGroupId : undefined}
                  ownsExpanded={hasWorkers ? showAll : undefined}
                  focused={props.activeKey === mkey}
                  open={expanded.has(mkey)}
                  dimmed={props.dimmed}
                  sessionId={member.latestSessionId}
                  dismissSessionId={member.dismissSessionId}
                />
                {drawnCount > 0 && d && (
                  <ul id={workersGroupId} role="group" className="m-0 list-none p-0">
                    {d.nodes.map(worker => {
                      const wkey = mappedWorkerId(team.key, member.key, worker.key)
                      return (
                        <li role="none" key={worker.key}>
                          <NodeCard
                            {...common}
                            pos={place(wkey)}
                            name={worker.name}
                            role={worker.model}
                            icon={<Bot aria-hidden="true" className="size-4 shrink-0 text-tertiary" />}
                            state={worker.state}
                            line={sessionLine(worker)}
                            recent={worker.recent}
                            moreTasks={worker.moreTasks}
                            accessibleName={nodeAccessibleName(t('mappedView.workerOf', { name: worker.name, member: member.name }), worker, props.now, t, worker.cost)}
                            cost={worker.cost}
                            treeKey={wkey}
                            level={4}
                            focused={props.activeKey === wkey}
                            open={expanded.has(wkey)}
                            dimmed={props.dimmed}
                            sessionId={worker.latestSessionId}
                            dismissSessionId={worker.dismissSessionId}
                          />
                        </li>
                      )
                    })}
                    {d.moreRunning > 0 && (
                      <li role="none">
                        <MoreWorkersNode
                          pos={place(mappedWorkerMoreId(team.key, member.key))}
                          treeKey={mappedWorkerMoreId(team.key, member.key)}
                          count={d.moreRunning}
                          member={member.name}
                          register={props.register}
                          onFocusKey={props.onFocusKey}
                          focused={props.activeKey === mappedWorkerMoreId(team.key, member.key)}
                          onOpen={props.onOpenWorkerList}
                          dimmed={props.dimmed}
                        />
                      </li>
                    )}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </li>
  )
}

type TFn = TFunction

/** Live-region text for one changed node; concurrent assignments of a team are told apart by number. */
export function announcementText(change: Pick<StateChange, 'name' | 'state' | 'assignment'> & { outcome?: 'delivered' }, t: TFn): string {
  const name = change.assignment ? t('mappedView.assignmentOf', { name: change.name, ...change.assignment }) : change.name
  return t('mappedView.announce', { name, state: t(stateKeyOf(change)) })
}

function timeText(node: { lastActiveAt: number }, now: number, t: TFn): string {
  if (node.lastActiveAt === 0) return t('mappedView.neverActive')
  const age = formatAge(now - node.lastActiveAt)
  return age ? t('teams.activity.ago', '{{age}} ago', { age }) : t('teams.activity.justNow', 'just now')
}

function nodeAccessibleName(
  label: string,
  node: { state: MappedNodeState; outcome?: 'delivered'; currentTask?: string; currentTaskFull?: string; lastActiveAt: number },
  now: number,
  t: TFn,
  cost?: MappedCost,
  workers?: WorkerSummary,
): string {
  const state = t(stateKeyOf(node))
  const time = timeText(node, now, t)
  const base = node.currentTask
    ? t('mappedView.nodeLabelTask', { label, state, task: node.currentTaskFull ?? node.currentTask, time })
    : t('mappedView.nodeLabel', { label, state, time })
  // The workers chip and the cost are part of the card's accessible name, so they need no separate tab stop
  const extra = [workers ? workersSummaryText(workers, t) : '', costSpoken(costDisplay(cost), t)].filter(Boolean)
  return extra.length ? `${base}, ${extra.join(', ')}` : base
}

/** "Workers: 2 working, 5 idle" (counts that are zero are left out; attention first) */
export function workersSummaryText(summary: WorkerSummary, t: TFn): string {
  const parts = [
    summary.working > 0 ? t('mappedView.workersWorking', { count: summary.working }) : '',
    summary.attention > 0 ? t('mappedView.workersAttention', { count: summary.attention }) : '',
    summary.idle > 0 ? t('mappedView.workersIdle', { count: summary.idle }) : '',
  ].filter(Boolean)
  return t('mappedView.workersLabel', { summary: parts.join(' · ') || t('mappedView.workersNone') })
}

/** Visible cost text: "$1.20", "at least $1.20" or "n/a". */
function costText(display: CostDisplay, t: TFn): string {
  if (display.kind === 'unknown') return t('mappedView.costUnknown')
  return display.kind === 'at-least' ? t('mappedView.costAtLeast', { amount: display.total }) : display.total
}

/** The same with the workers' share spelled out, for the title and the accessible name. */
function costSpoken(display: CostDisplay | undefined, t: TFn): string {
  if (!display) return ''
  const total = display.kind === 'unknown' ? t('mappedView.costUnknownSpoken') : t('mappedView.costSpoken', { cost: costText(display, t) })
  return display.kind !== 'unknown' && display.workers ? `${total}, ${t('mappedView.costOfWorkers', { amount: display.workers })}` : total
}

interface CardLine { text: string; full?: string; failed?: boolean; quiet?: boolean }

/** The one-liner under the state: the task (or why it failed), else when it was last active. `quiet` mutes a finished node's task. */
function cardLine(node: { state: MappedNodeState; currentTask?: string; currentTaskFull?: string; lastActiveAt: number }, now: number, t: TFn, quiet = false): CardLine {
  if (node.currentTask) return { text: node.currentTask, full: node.currentTaskFull, failed: node.state === 'failed', ...(quiet ? { quiet: true } : {}) }
  const time = timeText(node, now, t)
  return { text: node.lastActiveAt === 0 ? time : t('mappedView.idleSince', { time }), quiet: true }
}

function NodeCard(props: CardCommon & {
  pos: PositionedNode
  name: string
  role?: string
  icon?: React.ReactNode
  state: MappedNodeState
  /** `delivered` on an idle node that delivered: the state reads "Delivered" with a done icon */
  outcome?: 'delivered'
  /** A finished node (nothing running, nothing waiting on the user): drawn muted */
  finished?: boolean
  line: CardLine
  recent: readonly MappedTask[]
  moreTasks: number
  accessibleName: string
  /** Set on a team node that is one of several visible assignments of its team */
  assignment?: { index: number; total: number }
  /** Subtree cost, shown on the extra line */
  cost?: MappedCost
  /** Members with workers: the summary chip and its idle-workers toggle */
  workerChip?: { summary: WorkerSummary; showAll: boolean; canShowMore: boolean }
  treeKey: string
  level: number
  ownsId?: string
  ownsExpanded?: boolean
  /** This card holds the roving tab stop */
  focused: boolean
  /** History panel open */
  open: boolean
  dimmed?: boolean
  sessionId?: string
  /** Set while the card is failed through its own session: shows the dismiss button */
  dismissSessionId?: string
}) {
  const { pos, now, state } = props
  const { t } = useTranslation()
  const stateLabel = t(stateKeyOf(props))
  const panelId = `mapped-history-${props.treeKey.replace(/[^a-zA-Z0-9_-]/g, '-')}`
  const hasHistory = props.recent.length > 0
  const open = props.open && hasHistory
  const display = costDisplay(props.cost)
  const hasExtra = hasExtraRow({ cost: props.cost, workers: props.workerChip ? [props.workerChip] : [] })

  return (
    <div
      ref={props.register(props.treeKey)}
      role="treeitem"
      data-key={props.treeKey}
      data-state={state}
      data-finished={props.finished ? 'true' : undefined}
      aria-level={props.level}
      aria-expanded={props.ownsExpanded}
      aria-owns={props.ownsId}
      aria-label={props.accessibleName}
      tabIndex={props.focused ? 0 : -1}
      onFocus={() => props.onFocusKey(props.treeKey)}
      onClick={() => props.sessionId && props.onOpenSession(props.sessionId)}
      style={{ position: 'absolute', left: pos.x, top: pos.y, width: pos.width, height: pos.height }}
      className={cn(
        'box-border flex cursor-pointer flex-col overflow-hidden rounded-lg border bg-background p-2.5 text-label shadow-minimal',
        'transition-[top,left,height] duration-150 motion-reduce:transition-none',
        'hover:bg-fill-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2',
        STATE_BORDER[state],
        props.dimmed ? 'opacity-60' : props.finished && 'opacity-75',
      )}
    >
      <div className="flex h-5 shrink-0 items-center gap-2">
        {props.icon}
        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={props.name}>{props.name}</span>
        {props.assignment && (
          // Visible n/N; the card's accessible name carries the spelled-out version
          <span
            aria-hidden="true"
            data-testid="mapped-assignment-badge"
            title={t('mappedView.assignmentBadgeTitle', props.assignment)}
            className="shrink-0 rounded border border-subtle px-1 text-label-sm tabular-nums text-tertiary"
          >
            {`${props.assignment.index}/${props.assignment.total}`}
          </span>
        )}
      </div>

      <div className="mt-0.5 flex h-5 shrink-0 items-center gap-2">
        <StateChip state={state} outcome={props.outcome} label={stateLabel} />
        {state === 'failed' && props.dismissSessionId && props.onDismissFailed && (
          <button
            type="button"
            // Part of the active card's tab stop only, so the tree stays one tab stop overall
            tabIndex={props.focused ? 0 : -1}
            aria-label={t('mappedView.dismissFailed')}
            title={t('mappedView.dismissFailed')}
            data-testid="mapped-dismiss-failed"
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
            onClick={(e) => { e.stopPropagation(); props.onDismissFailed?.(props.dismissSessionId!) }}
          >
            <X aria-hidden="true" className="size-3" />
          </button>
        )}
        {props.role && <span className="min-w-0 flex-1 truncate text-label-sm text-tertiary" title={props.role}>{props.role}</span>}
      </div>

      <div className="mt-0.5 flex h-6 shrink-0 items-center gap-1">
        {/* Plain text only: this string is authored by another agent */}
        <p
          className={cn('min-w-0 flex-1 truncate text-label-sm', props.line.failed ? 'text-destructive' : props.line.quiet ? 'text-tertiary' : 'text-secondary')}
          title={props.line.full}
        >
          {props.line.text}
        </p>
        {hasHistory && (
          <button
            type="button"
            // Part of the active card's tab stop only, so the tree stays one tab stop overall
            tabIndex={props.focused ? 0 : -1}
            aria-expanded={open}
            aria-controls={panelId}
            aria-label={open ? t('mappedView.hideRecentTasks') : t('mappedView.showRecentTasks', { count: props.recent.length + props.moreTasks })}
            title={open ? t('mappedView.hideRecentTasks') : t('mappedView.showRecentTasks', { count: props.recent.length + props.moreTasks })}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-label-sm tabular-nums text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
            onClick={(e) => { e.stopPropagation(); props.onToggleExpanded(props.treeKey) }}
          >
            <History aria-hidden="true" className="size-3" />
            <span>{props.recent.length + props.moreTasks}</span>
            <ChevronDown aria-hidden="true" className={cn('size-3 transition-transform motion-reduce:transition-none', open && 'rotate-180')} />
          </button>
        )}
      </div>

      {hasExtra && (
        <div className="mt-0.5 flex h-5 shrink-0 items-center gap-2" data-testid="mapped-extra-row">
          {props.workerChip && (
            <span className="inline-flex min-w-0 flex-1 items-center gap-1 text-label-sm text-secondary">
              <Bot aria-hidden="true" className="size-3 shrink-0" />
              <span className="min-w-0 truncate" title={workersSummaryText(props.workerChip.summary, t)}>
                {[
                  props.workerChip.summary.working > 0 ? t('mappedView.workersWorking', { count: props.workerChip.summary.working }) : '',
                  props.workerChip.summary.attention > 0 ? t('mappedView.workersAttention', { count: props.workerChip.summary.attention }) : '',
                  props.workerChip.summary.idle > 0 ? t('mappedView.workersIdle', { count: props.workerChip.summary.idle }) : '',
                ].filter(Boolean).join(' · ') || t('mappedView.workersNone')}
              </span>
              {props.workerChip.canShowMore && (
                <button
                  type="button"
                  tabIndex={props.focused ? 0 : -1}
                  aria-pressed={props.workerChip.showAll}
                  aria-label={props.workerChip.showAll ? t('mappedView.hideIdleWorkers') : t('mappedView.showIdleWorkers')}
                  title={props.workerChip.showAll ? t('mappedView.hideIdleWorkers') : t('mappedView.showIdleWorkers')}
                  className="inline-flex size-6 shrink-0 items-center justify-center rounded text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
                  onClick={(e) => { e.stopPropagation(); props.onToggleWorkers(props.treeKey) }}
                >
                  <ChevronDown aria-hidden="true" className={cn('size-3 transition-transform motion-reduce:transition-none', props.workerChip.showAll && 'rotate-180')} />
                </button>
              )}
            </span>
          )}
          {display && (
            <span
              className={cn('shrink-0 text-label-sm tabular-nums', display.kind === 'unknown' ? 'text-tertiary' : 'text-secondary', !props.workerChip && 'ml-auto')}
              title={costSpoken(display, t)}
              data-cost={display.kind}
            >
              {costText(display, t)}
              {!props.workerChip && display.kind !== 'unknown' && display.workers && (
                <span className="text-tertiary">{` · ${t('mappedView.costOfWorkers', { amount: display.workers })}`}</span>
              )}
            </span>
          )}
        </div>
      )}

      {open && (
        <div id={panelId} className="shrink-0" style={{ marginTop: MAPPED_HISTORY_PAD }}>
          <div className="flex items-center border-t border-subtle text-label-sm text-tertiary" style={{ height: MAPPED_HISTORY_HEADER }}>{t('mappedView.recentTasks')}</div>
          <ul className="m-0 list-none p-0">
            {props.recent.map(task => (
              <RecentTaskRow key={task.sessionId} task={task} now={now} tabbable={props.focused} onOpen={props.onOpenSession} />
            ))}
          </ul>
          {props.moreTasks > 0 && (
            <div className="flex items-center text-label-sm text-tertiary" style={{ height: MAPPED_HISTORY_MORE }}>{t('mappedView.moreTasks', { count: props.moreTasks })}</div>
          )}
        </div>
      )}
    </div>
  )
}

/** "+n more" behind a member's first six running workers; opens the member's worker list in team settings. */
function MoreWorkersNode(props: {
  pos: PositionedNode
  treeKey: string
  count: number
  member: string
  register: (key: string) => (el: HTMLElement | null) => void
  onFocusKey: (key: string) => void
  focused: boolean
  onOpen?: () => void
  dimmed?: boolean
}) {
  const { t } = useTranslation()
  const label = t('mappedView.workersMoreLabel', { count: props.count, member: props.member })
  return (
    <div
      ref={props.register(props.treeKey)}
      role="treeitem"
      data-key={props.treeKey}
      aria-level={4}
      aria-label={label}
      tabIndex={props.focused ? 0 : -1}
      onFocus={() => props.onFocusKey(props.treeKey)}
      onClick={() => props.onOpen?.()}
      style={{ position: 'absolute', left: props.pos.x, top: props.pos.y, width: props.pos.width, height: props.pos.height }}
      className={cn(
        'box-border flex cursor-pointer items-center justify-center rounded-lg border border-dashed border-subtle bg-background px-2.5 text-label-sm text-secondary',
        'hover:bg-fill-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2',
        props.dimmed && 'opacity-60',
      )}
    >
      {t('mappedView.workersMore', { count: props.count })}
    </div>
  )
}

function RecentTaskRow({ task, now, tabbable, onOpen }: { task: MappedTask; now: number; tabbable: boolean; onOpen: (id: string) => void }) {
  const { t } = useTranslation()
  const age = formatAge(now - task.at)
  return (
    <li>
      <button
        type="button"
        // Part of the active node's tab stop only, so the tree stays one tab stop overall
        tabIndex={tabbable ? 0 : -1}
        style={{ height: MAPPED_HISTORY_ROW }}
        className="flex w-full min-w-0 items-center gap-1.5 rounded px-1 text-left text-label-sm text-secondary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
        onClick={(e) => { e.stopPropagation(); onOpen(task.sessionId) }}
        aria-label={`${task.title}, ${t(STATE_KEY[task.state])}`}
      >
        <span className={cn('shrink-0', STATE_TONE[task.state])}><StateGlyph state={task.state} /></span>
        <span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
        <span className="shrink-0 tabular-nums text-tertiary">{age ?? t('teams.activity.justNow', 'just now')}</span>
      </button>
    </li>
  )
}

// ── Container ────────────────────────────────────────────────────────────────

export interface MappedViewProps {
  project: ProjectConfig
  orchestratorSessionId: string
  /** Open the orchestrator chat (the parent switches back to Chat) */
  onOpenOrchestrator: () => void
  onEscape?: () => void
}

export function MappedView({ project, orchestratorSessionId, onOpenOrchestrator, onEscape }: MappedViewProps) {
  const { activeWorkspaceId, pendingPermissions, onDismissFailedStatus, refreshProjectMapMetadata } = useAppShellContext()
  React.useEffect(() => {
    if (!activeWorkspaceId) return
    let current = true
    void refreshProjectMapMetadata(project.id, () => current)
    return () => { current = false }
  }, [activeWorkspaceId, project.id, refreshProjectMapMetadata])
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const teams = useTeams(activeWorkspaceId)
  const now = useNow(60_000)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const width = useContainerWidth(rootRef)

  const hasPendingPrompt = React.useCallback((id: string) => (pendingPermissions.get(id)?.length ?? 0) > 0, [pendingPermissions])
  const orchestrator = metaMap.get(orchestratorSessionId)

  // The root node carries the derived title ("<Project> · Orchestrator"), not the session's stored name
  const { t } = useTranslation()
  const orchestratorTitle = orchestratorSessionName(project.name)
  const tree = React.useMemo(
    () => (orchestrator
      ? buildMappedTree({ orchestrator: { ...orchestrator, name: orchestratorTitle }, sessions: metaMap.values(), teams, hasPendingPrompt, rollup: rollupCost })
      : null),
    [orchestrator, orchestratorTitle, metaMap, teams, hasPendingPrompt],
  )
  const split = React.useMemo(() => (tree ? filterInactiveTeams(tree, now) : { visible: [], hidden: [] }), [tree, now])
  const [showInactive, setShowInactive] = React.useState(false)

  // Orientation: the user's choice (per project) wins, except that a narrow pane reflows to vertical
  const [stored, setStored] = React.useState<MappedOrientation | null>(
    () => storage.get<MappedOrientation | null>(storage.KEYS.mappedViewOrientation, null, project.id),
  )
  const narrow = width < MAPPED_VERTICAL_BELOW_PX
  const orientation: MappedOrientation = narrow ? 'vertical' : (stored ?? 'horizontal')
  const onOrientationChange = (next: MappedOrientation) => {
    setStored(next)
    storage.set(storage.KEYS.mappedViewOrientation, next, project.id)
  }

  // Live regions: announce state changes (batched), failures assertively. Not on first render.
  const prevSnapshot = React.useRef<ReturnType<typeof snapshotStates> | undefined>(undefined)
  const [announcement, setAnnouncement] = React.useState('')
  const [alert, setAlert] = React.useState('')
  React.useEffect(() => {
    if (!tree) return
    // The nodes on screen, with the badge on screen; keys are stable per node, so a reorder, a
    // renumbered badge or a node hiding changes no state and announces nothing
    const next = snapshotStates(split.visible)
    const changes = stateChanges(prevSnapshot.current, next)
    prevSnapshot.current = next
    if (changes.length === 0) return
    const text = (c: StateChange) => announcementText(c, t)
    setAnnouncement(changes.filter(c => c.state !== 'failed').slice(0, 3).map(text).join('. '))
    setAlert(changes.filter(c => c.state === 'failed').map(text).join('. '))
  }, [tree, split, t])

  // Members whose idle workers are drawn: remembered per project, like the orientation
  const [shownWorkers, onShownWorkersChange] = useAtom(mappedWorkersShownAtom(project.id))

  const open = (sessionId: string) => {
    if (sessionId === orchestratorSessionId) onOpenOrchestrator()
    else navigate(routes.view.projectSpace(project.slug, sessionId))
  }

  return (
    <div ref={rootRef} className="h-full min-h-0">
      {tree ? (
        <MappedTreeView
          tree={tree}
          visibleTeams={split.visible}
          hiddenTeams={split.hidden}
          showInactive={showInactive}
          onShowInactiveChange={setShowInactive}
          orientation={orientation}
          canToggleOrientation={!narrow}
          onOrientationChange={onOrientationChange}
          now={now}
          onOpenSession={open}
          onEscape={onEscape}
          shownWorkers={shownWorkers}
          onShownWorkersChange={onShownWorkersChange}
          onOpenWorkerList={() => navigate(routes.view.settings('teams'))}
          onDismissFailed={onDismissFailedStatus}
          announcement={announcement}
          alert={alert}
        />
      ) : (
        <div className="p-4 text-label text-tertiary">{t('mappedView.error')}</div>
      )}
    </div>
  )
}
