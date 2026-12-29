/**
 * TeamActivityStrip — the work a session delegated through the team tools, shown between the chat
 * header and the messages: each delegated session (and, nested, the work it delegated in turn) with
 * its profile, team, title, status, time and result, plus Open / Message / Stop actions.
 *
 * Collapsible: the header line summarises ("1 needs approval · 3 running · 2 done"); with more than a
 * few rows the strip starts collapsed, unless a row needs approval. Hidden when the session delegated
 * nothing. Every action is a visible button (touch-friendly, nothing hover-only).
 *
 * "Needs approval" (#23): a delegated session blocked on a permission or admin-approval prompt shows
 * that prompt in its own session, which the user usually isn't viewing. The row says so and offers
 * Open. The prompt state is AppShell's `pendingPermissions` (the sidebar's "Waiting for you" source),
 * filled from `permission_request` events the server sends to the whole workspace.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { atom, useAtomValue, useStore } from 'jotai'
import { selectAtom } from 'jotai/utils'
import { AlertCircle, ArrowUpRight, BellOff, Check, ChevronRight, CircleDashed, CircleSlash, Hand, MessageSquare, Send, Square, Users, X } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@craft-agent/ui'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { markSessionPrivateLockedAtom, delegationIndexAtom, sessionMetaMapAtom } from '@/atoms/sessions'
import { projectsAtom } from '@/atoms/projects'
import { mappedWorkersShownAtom } from '@/atoms/mapped-workers'
import { useTeams } from '@/atoms/teams'
import { useAppShellContext } from '@/context/AppShellContext'
import { Button } from '@/components/ui/button'
import { navigate, routes } from '@/lib/navigate'
import { cn } from '@/lib/utils'
import {
  activeDelegationCount,
  buildDelegationRowsFromIndex,
  canStopDelegation,
  countDelegations,
  delegationDisplayStatus,
  formatAge,
  formatDuration,
  sameDelegationRows,
  stripExpanded,
  summaryParts,
  teamBadgeInfo,
  type DelegationCounts,
  type DelegationDisplayStatus,
  type DelegationRow,
  type HasPendingPrompt,
} from './team-chat-helpers'
import { buildMappedTree, mappedActivityRows } from '@/components/projects/mapped-tree'
import { sendDelegationMessage } from './send-delegation-message'
import { isManualContinuation, ManualContinuation } from './ManualContinuation'

export interface TeamActivityStripProps {
  sessionId: string
  workspaceId?: string
}

/** Session ids of the workspace's orchestration-project orchestrators. */
function orchestratorIdsOf(projects: ReadonlyArray<{ config: { mode?: string; orchestratorSessionId?: string } }>): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const p of projects) if (p.config.mode === 'orchestration' && p.config.orchestratorSessionId) ids.add(p.config.orchestratorSessionId)
  return ids
}

/** Re-renders only when a delegated session's shown fields change, not on every streamed delta. */
function useDelegationRows(sessionId: string): DelegationRow[] {
  const rowsAtom = React.useMemo(
    () => selectAtom(
      // Orchestrator ids (one per orchestration project) decide whether private children are left out
      atom(get => ({ index: get(delegationIndexAtom), ids: orchestratorIdsOf(get(projectsAtom)) })),
      ({ index, ids }) => buildDelegationRowsFromIndex(sessionId, index, ids.has(sessionId)),
      sameDelegationRows,
    ),
    [sessionId],
  )
  return useAtomValue(rowsAtom)
}

/** Current time, ticking every second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

export function TeamActivityStrip({ sessionId, workspaceId }: TeamActivityStripProps) {
  const { t, i18n } = useTranslation()
  const allRows = useDelegationRows(sessionId)
  const scopeAtom = React.useMemo(() => selectAtom(
    atom(get => {
      const meta = get(sessionMetaMapAtom)
      const session = meta.get(sessionId)
      const project = get(projectsAtom).find(p => p.config.id === session?.projectId && p.config.mode === 'orchestration')
      const root = project?.config.orchestratorSessionId ? meta.get(project.config.orchestratorSessionId) : undefined
      if (!session || !project || !root || root.workspaceId !== session.workspaceId) return null
      const rows = buildDelegationRowsFromIndex(root.id, get(delegationIndexAtom), true)
      if (sessionId !== root.id && !rows.some(row => row.session.id === sessionId)) return null
      return { projectId: project.config.id, root, rows }
    }),
    value => value,
    (a, b) => a === b || (!!a && !!b && a.projectId === b.projectId && a.root === b.root &&
      a.rows.length === b.rows.length && a.rows.every((row, i) => row.depth === b.rows[i]?.depth && row.session === b.rows[i]?.session)),
  ), [sessionId])
  const scope = useAtomValue(scopeAtom)
  const shownWorkers = useAtomValue(mappedWorkersShownAtom(scope?.projectId))
  const teams = useTeams(workspaceId)
  const { pendingPermissions } = useAppShellContext()
  const hasPendingPrompt = React.useCallback<HasPendingPrompt>(
    id => (pendingPermissions.get(id)?.length ?? 0) > 0,
    [pendingPermissions],
  )
  const [expandedOverride, setExpandedOverride] = React.useState<boolean | null>(null)
  React.useEffect(() => { setExpandedOverride(null) }, [sessionId])

  const [mapNow, setMapNow] = React.useState(() => Date.now())
  const isMapped = scope !== null
  React.useEffect(() => {
    if (!isMapped) return
    setMapNow(Date.now())
    const timer = setInterval(() => setMapNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [isMapped])
  const tree = React.useMemo(() => scope && buildMappedTree({
    orchestrator: scope.root, sessions: scope.rows.map(row => row.session), teams, hasPendingPrompt,
  }), [scope, teams, hasPendingPrompt])
  const rows = React.useMemo(() => tree
    ? mappedActivityRows(tree, allRows, new Set(shownWorkers), mapNow)
    : allRows, [tree, allRows, shownWorkers, mapNow])

  if (rows.length === 0) return null

  const counts = countDelegations(rows, hasPendingPrompt)
  const manualWait = rows.some(({ session }) => isManualContinuation(session.delegation))
  const expanded = expandedOverride ?? (manualWait || stripExpanded(null, rows.length, counts))
  return (
    <TeamActivityStripBody
      rows={rows}
      counts={counts}
      manualWait={manualWait}
      hasPendingPrompt={hasPendingPrompt}
      expanded={expanded}
      onToggle={() => setExpandedOverride(!expanded)}
      teams={teams}
      t={t}
      locale={i18n.language}
    />
  )
}

type T = ReturnType<typeof useTranslation>['t']

function TeamActivityStripBody({ rows, counts, manualWait, hasPendingPrompt, expanded, onToggle, teams, t, locale }: {
  rows: DelegationRow[]
  counts: DelegationCounts
  manualWait: boolean
  hasPendingPrompt: HasPendingPrompt
  expanded: boolean
  onToggle: () => void
  teams: readonly AgentTeam[]
  t: T
  locale: string
}) {
  const now = useNow(expanded && activeDelegationCount(counts) > 0)
  const listId = React.useId()

  return (
    <section
      aria-label={t('teams.activity.title', 'Team activity')}
      className="shrink-0 border-b border-subtle"
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={listId}
        className={cn(
          'flex w-full min-h-control in-data-compact:min-h-11 items-center gap-2 px-3 text-left text-label-sm text-secondary',
          'hover:bg-fill-hover active:bg-fill-pressed transition-[background-color] duration-micro ease-out-subtle hover:duration-instant',
        )}
      >
        <ChevronRight aria-hidden="true" className={cn('size-3.5 shrink-0 text-tertiary transition-transform duration-micro', expanded && 'rotate-90')} />
        <Users aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="font-medium text-foreground">{t('teams.activity.title', 'Team activity')}</span>
        {manualWait && <span className="shrink-0 text-info">{t('teams.activity.needsYourInput', 'Needs your input')}</span>}
        <span className="min-w-0 truncate text-tertiary">{summaryText(counts, t)}</span>
        {(counts.needsApproval > 0 || counts.running > 0) && (
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {counts.needsApproval > 0 && <Hand aria-hidden="true" className="size-3.5 text-info" />}
            {counts.running > 0 && <Spinner className="text-label-sm text-accent" />}
          </span>
        )}
      </button>
      {expanded && (
        <ul id={listId} className="max-h-[40vh] overflow-y-auto px-2 pb-2">
          {rows.map(row => (
            <DelegationRowView
              key={row.session.id}
              row={row}
              status={delegationDisplayStatus(row.session, hasPendingPrompt)}
              now={now}
              teams={teams}
              t={t}
              locale={locale}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

function summaryText(counts: DelegationCounts, t: T): string {
  return summaryParts(counts).map(({ key, count }) => {
    switch (key) {
      case 'needsApproval': return t('teams.activity.countNeedsApproval', '{{count}} needs approval', { count })
      case 'running': return t('teams.activity.countRunning', '{{count}} running', { count })
      case 'done': return t('teams.activity.countDone', '{{count}} done', { count })
      case 'failed': return t('teams.activity.countFailed', '{{count}} failed', { count })
      case 'dismissed': return t('teams.activity.countDismissed', '{{count}} failed · dismissed', { count })
      case 'stopped': return t('teams.activity.countStopped', '{{count}} stopped', { count })
    }
  }).join(' · ')
}

function StatusGlyph({ status, label }: { status: DelegationDisplayStatus; label: string }) {
  const common = 'size-3.5 shrink-0'
  return (
    <span className="inline-flex shrink-0 items-center" role="img" aria-label={label} title={label}>
      {status === 'needs-approval' ? <Hand aria-hidden="true" className={cn(common, 'text-info')} />
        : status === 'working' ? <Spinner className="text-label-sm text-accent" />
        : status === 'waiting' ? <CircleDashed aria-hidden="true" className={cn(common, 'text-accent')} />
        : status === 'delivered' ? <Check aria-hidden="true" className={cn(common, 'text-success')} />
        : status === 'failed' ? <AlertCircle aria-hidden="true" className={cn(common, 'text-destructive')} />
        : status === 'failed-dismissed' ? <AlertCircle aria-hidden="true" className={cn(common, 'text-tertiary')} />
        : <CircleSlash aria-hidden="true" className={cn(common, 'text-tertiary')} />}
    </span>
  )
}

function statusLabel(status: DelegationDisplayStatus, t: T): string {
  switch (status) {
    case 'needs-approval': return t('teams.activity.status.needsApproval', 'Needs approval')
    case 'working': return t('teams.activity.status.working', 'Working')
    case 'waiting': return t('teams.activity.status.waiting', 'Waiting')
    case 'delivered': return t('teams.activity.status.delivered', 'Delivered')
    case 'failed': return t('teams.activity.status.failed', 'Failed')
    case 'failed-dismissed': return t('teams.activity.status.failedDismissed', 'Failed · dismissed')
    case 'stopped': return t('teams.activity.status.stopped', 'Stopped')
  }
}

const actionButton = cn(
  'inline-flex size-7 in-data-compact:size-9 shrink-0 items-center justify-center rounded-md text-secondary',
  'hover:bg-fill-hover hover:text-foreground active:bg-fill-pressed disabled:pointer-events-none disabled:text-disabled',
  'transition-[background-color,color] duration-micro ease-out-subtle hover:duration-instant',
)

function DelegationRowView({ row, status, now, teams, t, locale }: {
  row: DelegationRow
  status: DelegationDisplayStatus
  now: number
  teams: readonly AgentTeam[]
  t: T
  locale: string
}) {
  const { session, depth } = row
  const { delegation } = session
  const { onDismissFailedStatus } = useAppShellContext()
  const [messageOpen, setMessageOpen] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [sending, setSending] = React.useState(false)
  const [stopping, setStopping] = React.useState(false)
  const store = useStore()
  const inputRef = React.useRef<HTMLInputElement>(null)

  const label = statusLabel(status, t)
  const info = session.team ? teamBadgeInfo(teams, session.team) : undefined
  const who = info?.role ? `${info.label} — ${info.role}` : info?.label
  const done = status === 'delivered' || status === 'failed' || status === 'failed-dismissed' || status === 'stopped'
  const age = formatAge(now - delegation.updatedAt, locale)
  const time = done
    ? (age ? t('teams.activity.ago', '{{age}} ago', { age }) : t('teams.activity.justNow', 'just now'))
    : formatDuration(now - delegation.startedAt, locale)
  const timeTitle = done
    ? new Date(delegation.updatedAt).toLocaleString()
    : t('teams.activity.elapsedTitle', 'Started {{time}}', { time: new Date(delegation.startedAt).toLocaleString() })

  React.useEffect(() => { if (messageOpen) inputRef.current?.focus() }, [messageOpen])

  const open = () => navigate(routes.view.allSessions(session.id))
  const stop = async () => {
    setStopping(true)
    try {
      await window.electronAPI.cancelProcessing(session.id, false)
    } catch (error) {
      toast.error(t('teams.activity.stopFailed', 'Could not stop this session'), {
        description: error instanceof Error ? error.message : undefined,
      })
    } finally {
      setStopping(false)
    }
  }
  // "Message sent" only once the server has taken the message (the RPC resolves when it is stored);
  // a failure keeps the text and the form open so nothing is lost
  const send = async () => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    const result = await sendDelegationMessage(
      (id, body) => window.electronAPI.sendMessage(id, body),
      session.id,
      text,
      t('teams.genericError', 'Something went wrong. Try again.'),
    )
    setSending(false)
    if (!result) return
    if (result.ok) {
      setDraft('')
      setMessageOpen(false)
      toast.success(t('teams.activity.messageSent', 'Message sent to {{name}}', { name: info?.label ?? delegation.title }))
      return
    }
    // Private and locked for this connection: lock the session here too, as the chat's own send does (#14)
    if (result.privateLocked) store.set(markSessionPrivateLockedAtom, session.id)
    toast.error(t('teams.activity.sendFailed', 'Could not send the message'), { description: result.message })
  }

  return (
    <li className="rounded-md py-1.5 pr-1" style={{ paddingLeft: `${8 + depth * 16}px` }}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center text-label" aria-hidden="true">
          {info?.icon ?? <Users className="size-3.5 text-tertiary" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5 text-label-sm">
            <StatusGlyph status={status} label={label} />
            <span className="min-w-0 truncate font-medium text-foreground" title={delegation.task}>{delegation.title}</span>
            <span className="ml-auto shrink-0 tabular-nums text-tertiary" title={timeTitle}>{time}</span>
          </div>
          <div className="flex min-w-0 items-center gap-1 text-label-sm text-tertiary">
            {who && <span className="min-w-0 truncate">{who}</span>}
            {info && <span aria-hidden="true">·</span>}
            {info && <span className="shrink-0 truncate">{info.teamName}</span>}
            {!info && <span className="truncate">{label}</span>}
          </div>
          {status === 'needs-approval' && (
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-label-sm text-info">
              <span className="min-w-0">{t('teams.activity.needsApprovalHint', 'Waiting for your approval in this session')}</span>
              <Button type="button" size="sm" variant="secondary" onClick={open}
                aria-label={t('teams.activity.openToApproveLabel', 'Open {{name}} to approve', { name: info?.label ?? delegation.title })}>
                {t('teams.activity.open', 'Open')}
              </Button>
            </div>
          )}
          <ManualContinuation delegation={delegation} onOpen={open}
            hint={t('teams.activity.manualContinuationHint', 'Send one message in this session to resume the lead.')}
            openLabel={t('teams.activity.open', 'Open')} />
          {done && delegation.summary && (
            <p className={cn('mt-0.5 line-clamp-2 text-label-sm', status === 'failed' ? 'text-destructive' : 'text-secondary')} title={delegation.summary}>
              {delegation.summary}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {status === 'failed' && (
            <button type="button" className={actionButton} onClick={() => onDismissFailedStatus(session.id)}
              aria-label={t('teams.activity.dismissFailed', 'Dismiss failed status')} title={t('teams.activity.dismissFailed', 'Dismiss failed status')}>
              <BellOff aria-hidden="true" className="size-4" />
            </button>
          )}
          <button type="button" className={actionButton} onClick={open}
            aria-label={t('teams.activity.open', 'Open')} title={t('teams.activity.open', 'Open')}>
            <ArrowUpRight aria-hidden="true" className="size-4" />
          </button>
          <button type="button" className={cn(actionButton, messageOpen && 'bg-fill-hover text-foreground')}
            onClick={() => setMessageOpen(v => !v)} aria-expanded={messageOpen}
            aria-label={t('teams.activity.message', 'Message')} title={t('teams.activity.message', 'Message')}>
            <MessageSquare aria-hidden="true" className="size-4" />
          </button>
          {canStopDelegation(session) && (
            <button type="button" className={cn(actionButton, 'hover:text-destructive')} onClick={() => void stop()} disabled={stopping}
              aria-label={t('teams.activity.stop', 'Stop')} title={t('teams.activity.stop', 'Stop')}>
              <Square aria-hidden="true" className="size-3.5 fill-current" />
            </button>
          )}
        </div>
      </div>
      {messageOpen && (
        <form
          className="mt-1.5 flex items-center gap-1 pl-7"
          onSubmit={(e) => { e.preventDefault(); void send() }}
        >
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            readOnly={sending}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setMessageOpen(false) } }}
            placeholder={t('teams.activity.messagePlaceholder', 'Message {{name}}…', { name: info?.label ?? delegation.title })}
            aria-label={t('teams.activity.messageLabel', 'Message to this session')}
            className="h-7 in-data-compact:h-9 min-w-0 flex-1 rounded-md border border-subtle bg-background px-2 text-label-sm outline-none focus:border-strong"
          />
          <button type="submit" className={actionButton} disabled={!draft.trim() || sending}
            aria-label={t('teams.activity.send', 'Send')} title={t('teams.activity.send', 'Send')}>
            <Send aria-hidden="true" className="size-4" />
          </button>
          <button type="button" className={actionButton} onClick={() => setMessageOpen(false)}
            aria-label={t('teams.activity.cancel', 'Cancel')} title={t('teams.activity.cancel', 'Cancel')}>
            <X aria-hidden="true" className="size-4" />
          </button>
        </form>
      )}
    </li>
  )
}
