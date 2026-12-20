/**
 * OrchestratorStrip: the live team strip of an orchestration project's command centre — what the
 * teams are doing right now, in one compact row under the command bar.
 *
 * - Derived from the Map's own data (`buildMappedTree` + the 24h rule via `buildStripModel`), so
 *   strip and Map never disagree. Strings from teams are plain React text, never markup.
 * - A summary chip ("2 working · 1 need attention") with a disclosure, then up to four chips, one
 *   per assignment (attention first, then running, then finished, the Map's order; they wrap rather
 *   than clip; the task shows inline on wide panels only). A finished chip stays, muted, with its
 *   final state ("Delivered", failed, ...) until the 24h rule hides it. "+N more" opens the Map.
 *   A chip opens its assignment's lead session.
 * - Below 40rem (the panel container) only the summary chip and the disclosure remain; the
 *   disclosure opens the whole list vertically.
 * - State is icon + text, never colour alone. A polite live region announces state changes (not on
 *   first render). A failure to derive the strip leaves the chat usable (error boundary).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { ChevronDown } from 'lucide-react'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { delegationIndexAtom, sessionMetaMapAtom } from '@/atoms/sessions'
import { useTeams } from '@/atoms/teams'
import { useAppShellContext } from '@/context/AppShellContext'
import { cn } from '@/lib/utils'
import { buildMappedTree, filterInactiveTeams, snapshotStates, stateChanges, type MappedTeamNode } from './mapped-tree'
import { announcementText, StateGlyph, stateKeyOf, STATE_TONE } from './MappedView'
import { buildStripModel, type StripChip, type StripModel } from './orchestrator-console'

// ── Presentational ───────────────────────────────────────────────────────────

export interface OrchestratorStripViewProps {
  model: StripModel
  onOpenSession: (sessionId: string) => void
  /** "+N more" and the empty line's neighbour: show the whole map */
  onOpenMap: () => void
  /** Polite live-region text (state changes) */
  announcement?: string
  /** Start expanded (fixtures and tests) */
  initialExpanded?: boolean
  className?: string
}

export function OrchestratorStripView({ model, onOpenSession, onOpenMap, announcement, initialExpanded = false, className }: OrchestratorStripViewProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = React.useState(initialExpanded)
  const listId = React.useId()
  const label = t('orchestrator.strip.label')
  const summary = t('mappedView.summary', { working: model.working, attention: model.attention })

  return (
    <section role="region" aria-label={label} className={cn('shrink-0 border-b border-subtle px-3 py-1.5 text-label', className)}>
      <div role="status" aria-live="polite" className="sr-only">{announcement}</div>
      {model.empty ? (
        <p className="m-0 text-tertiary">{t('orchestrator.strip.empty')}</p>
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={expanded ? listId : undefined}
              aria-label={`${summary}. ${expanded ? t('orchestrator.strip.collapse') : t('orchestrator.strip.expand')}`}
              onClick={() => setExpanded(v => !v)}
              className={cn(
                'inline-flex min-h-6 shrink-0 items-center gap-1 rounded-md border px-2 font-medium focus-visible:outline focus-visible:outline-2',
                model.attention > 0 ? 'border-info/50 bg-info/10 text-info' : 'border-subtle text-secondary hover:bg-fill-hover',
              )}
            >
              <span>{summary}</span>
              <ChevronDown aria-hidden="true" className={cn('size-3.5 transition-transform motion-reduce:transition-none', expanded && 'rotate-180')} />
            </button>
            {/* Narrow panels keep the summary only; the disclosure opens the list below */}
            <ul className="m-0 flex min-w-0 list-none flex-wrap items-center gap-1.5 p-0 @max-[40rem]/panel:hidden">
              {model.inline.map(chip => (
                <li key={chip.key} className="min-w-0 max-w-full">
                  <Chip chip={chip} onOpenSession={onOpenSession} />
                </li>
              ))}
              {model.overflow > 0 && (
                <li className="shrink-0">
                  <button
                    type="button"
                    onClick={onOpenMap}
                    className="min-h-6 rounded-md px-2 text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
                  >
                    {t('orchestrator.strip.more', { count: model.overflow })}
                  </button>
                </li>
              )}
            </ul>
          </div>
          {expanded && (
            <ul id={listId} aria-label={label} className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0">
              {model.all.map(chip => (
                <li key={chip.key}>
                  <Chip chip={chip} onOpenSession={onOpenSession} full />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  )
}

function Chip({ chip, onOpenSession, full }: { chip: StripChip; onOpenSession: (id: string) => void; full?: boolean }) {
  const { t } = useTranslation()
  const state = t(stateKeyOf(chip))
  // A team's assignments share a name: the accessible name says which one this is
  const chipName = chip.assignment ? t('mappedView.assignmentOf', { name: chip.name, ...chip.assignment }) : chip.name
  const name = chip.task
    ? t('orchestrator.strip.chipLabel', { name: chipName, state, task: chip.task })
    : t('orchestrator.strip.chipLabelIdle', { name: chipName, state })
  return (
    <button
      type="button"
      disabled={!chip.sessionId}
      aria-label={name}
      title={chip.task ? `${chip.name}: ${chip.task}` : chip.name}
      onClick={() => chip.sessionId && onOpenSession(chip.sessionId)}
      data-finished={chip.finished ? 'true' : undefined}
      className={cn(
        'flex min-h-6 min-w-0 max-w-full items-center gap-1.5 overflow-hidden rounded-md border px-2 text-left hover:bg-fill-hover focus-visible:outline focus-visible:outline-2',
        chip.attention ? 'border-info/40' : 'border-subtle',
        // A finished assignment stays on the strip, quieter than the work in flight
        chip.finished && 'opacity-75 hover:opacity-100 focus-visible:opacity-100',
        full && 'w-full',
      )}
    >
      <span className={cn('inline-flex shrink-0 items-center gap-1 font-medium', STATE_TONE[chip.state])}>
        <StateGlyph state={chip.state} outcome={chip.outcome} />
      </span>
      <span className={cn('min-w-0 max-w-[20ch] truncate font-medium', chip.finished ? 'text-secondary' : 'text-foreground')}>{chip.icon ? `${chip.icon} ` : ''}{chip.name}</span>
      {chip.assignment && (
        <span
          aria-hidden="true"
          data-testid="strip-assignment-badge"
          title={t('mappedView.assignmentBadgeTitle', chip.assignment)}
          className="shrink-0 rounded border border-subtle px-1 text-label-sm tabular-nums text-tertiary"
        >
          {`${chip.assignment.index}/${chip.assignment.total}`}
        </span>
      )}
      {/* Visible state text, in addition to the glyph: never colour or icon alone */}
      <span aria-hidden="true" className={cn('shrink-0 text-label-sm', STATE_TONE[chip.state])}>{state}</span>
      {/* Inline chips show the task only when the panel is wide; the title, the accessible name and the expanded list always have it */}
      {chip.task && <span aria-hidden="true" className={cn('min-w-0 truncate text-tertiary', !full && 'hidden max-w-[24ch] @min-[80rem]/panel:inline')}>{chip.task}</span>}
    </button>
  )
}

// ── Live-region announcements ────────────────────────────────────────────────

/**
 * Announce nodes whose state changed since the last render (never on first render). Takes the
 * visible nodes: keys are stable per assignment, so a reorder, a renumbered badge or a node hiding
 * announces nothing, and a delivered node is announced once, when it delivers.
 */
function useStateAnnouncement(visible: readonly MappedTeamNode[] | null): string {
  const { t } = useTranslation()
  const prev = React.useRef<ReturnType<typeof snapshotStates> | undefined>(undefined)
  const [text, setText] = React.useState('')
  React.useEffect(() => {
    if (!visible) return
    const next = snapshotStates(visible)
    const changes = stateChanges(prev.current, next)
    prev.current = next
    if (changes.length === 0) return
    setText(changes.slice(0, 3).map(c => announcementText(c, t)).join('. '))
  }, [visible, t])
  return text
}

function useMinute(): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

// ── Connected ────────────────────────────────────────────────────────────────

export interface OrchestratorStripProps {
  project: Pick<ProjectConfig, 'id' | 'slug'>
  orchestratorSessionId: string
  onOpenSession: (sessionId: string) => void
  onOpenMap: () => void
  onOpenDetails?: () => void
  announce?: boolean
}

class StripBoundary extends React.Component<{ fallback: React.ReactNode; children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: unknown) { console.error('[OrchestratorStrip] failed:', error) }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

function ConnectedStrip({ orchestratorSessionId, onOpenSession, onOpenMap, onOpenDetails, announce = true }: OrchestratorStripProps) {
  const { t } = useTranslation()
  const { activeWorkspaceId, pendingPermissions } = useAppShellContext()
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const delegationIndex = useAtomValue(delegationIndexAtom)
  const teams = useTeams(activeWorkspaceId)
  const now = useMinute()
  const hasPendingPrompt = React.useCallback((id: string) => (pendingPermissions.get(id)?.length ?? 0) > 0, [pendingPermissions])
  const orchestrator = metaMap.get(orchestratorSessionId)

  const tree = React.useMemo(
    () => (orchestrator ? buildMappedTree({ orchestrator, sessions: [], delegationIndex, teams, hasPendingPrompt }) : null),
    [orchestrator, delegationIndex, teams, hasPendingPrompt],
  )
  const model = React.useMemo(() => (tree ? buildStripModel(tree, now) : null), [tree, now])
  const visible = React.useMemo(() => (tree ? filterInactiveTeams(tree, now).visible : null), [tree, now])
  const announcement = useStateAnnouncement(visible)

  if (!model) return null
  if (onOpenDetails) {
    return (
      <>
        <div role="status" className="sr-only">{announcement}</div>
        {(model.working > 0 || model.attention > 0) && (
          <button
            type="button"
            onClick={onOpenDetails}
            className={cn(
              'flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 border-b border-subtle px-3 text-label-sm hover:bg-fill-hover',
              model.attention > 0 ? 'text-info' : 'text-secondary',
            )}
          >
            {model.attention > 0 && <span>{t('mappedView.workersAttention', { count: model.attention })}</span>}
            {model.working > 0 && <span>{t('mappedView.workersWorking', { count: model.working })}</span>}
          </button>
        )}
      </>
    )
  }
  return <OrchestratorStripView model={model} onOpenSession={onOpenSession} onOpenMap={onOpenMap} announcement={announce ? announcement : undefined} />
}

export function OrchestratorStrip(props: OrchestratorStripProps) {
  const { t } = useTranslation()
  return (
    <StripBoundary fallback={<div role="status" className="shrink-0 border-b border-subtle px-3 py-1.5 text-label text-tertiary">{t('orchestrator.strip.error')}</div>}>
      <ConnectedStrip {...props} />
    </StripBoundary>
  )
}
