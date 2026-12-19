/**
 * TeamReportCard — a delegated team member's report in the parent session (#21).
 *
 * The runtime admits it as a user-role message so it drives a turn, but the user did not write it and
 * its text comes from another agent (untrusted data). It renders as a neutral card on the left with a
 * "Team report" badge, never as the user's bubble. The body is plain text (not markdown, no links or
 * images from untrusted content) and collapses when long. Shared by the app and the session viewer.
 */
import { useId, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowUpRight, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleSlash, Users } from 'lucide-react'
import type { TeamReportMeta } from '@craft-agent/core/types'
import { cn } from '../../lib/utils'
import { normalizeTeamReportMeta, parseTeamReport, shouldCollapseTeamReport, teamReportLabel } from './team-report'

const OUTCOMES = {
  delivered: { icon: CircleCheck, className: 'text-success', fallback: 'Delivered' },
  failed: { icon: CircleAlert, className: 'text-destructive', fallback: 'Failed' },
  stopped: { icon: CircleSlash, className: 'text-secondary', fallback: 'Stopped' },
} as const

export interface TeamReportCardProps {
  content: string
  report: TeamReportMeta
  /** Shows an "Open session" button that calls this with the reporting session's id; omit where the session can't be opened (the viewer, popovers). */
  onOpenSession?: (sessionId: string) => void
}

export function TeamReportCard({ content, report: rawReport, onOpenSession }: TeamReportCardProps) {
  // Stored data: never index with an unchecked outcome
  const report = useMemo(() => normalizeTeamReportMeta(rawReport) ?? { fromSessionId: '', profileName: '', role: '', teamName: '', outcome: 'stopped' as const }, [rawReport])
  const { t } = useTranslation()
  const parsed = useMemo(() => parseTeamReport(content), [content])
  const collapsible = shouldCollapseTeamReport(parsed.body)
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId()

  const outcome = OUTCOMES[report.outcome]
  const OutcomeIcon = outcome.icon
  const outcomeText = t(`teams.report.outcome.${report.outcome}`, outcome.fallback)
  const title = t('teams.report.title', 'Team report')
  const who = t('teams.report.from', '{{name}} ({{role}}, {{team}})', { name: report.profileName, role: report.role, team: report.teamName })
  const ariaLabel = t('teams.report.aria', '{{title}} from {{who}}: {{outcome}}. Not written by you.', { title, who, outcome: outcomeText })

  return (
    <article
      aria-label={ariaLabel}
      data-team-report=""
      className="min-w-0 max-w-full rounded-md border border-separator bg-fill-hover px-3 py-2.5"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 text-label-sm">
        <span className="inline-flex shrink-0 items-center gap-1 font-semibold text-secondary">
          <Users aria-hidden="true" className="size-3.5" />
          {title}
        </span>
        <span className="min-w-0 break-words text-foreground">{who}</span>
        <span className={cn('inline-flex shrink-0 items-center gap-1 font-medium', outcome.className)}>
          <OutcomeIcon aria-hidden="true" className="size-3.5" />
          {outcomeText}
        </span>
        {onOpenSession && report.fromSessionId && (
          <button
            type="button"
            className="ml-auto inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-label-sm text-secondary hover:bg-fill-hover hover:text-foreground"
            onClick={() => onOpenSession(report.fromSessionId)}
            title={teamReportLabel(report, outcomeText)}
          >
            {t('teams.report.open', 'Open session')}
            <ArrowUpRight aria-hidden="true" className="size-3" />
          </button>
        )}
      </header>

      {parsed.title && !parsed.summary.includes(parsed.title) && (
        <p className="mt-1.5 select-text break-words text-label font-medium text-foreground">{parsed.title}</p>
      )}

      {parsed.summary && (
        <p className="mt-1.5 select-text break-words text-label-sm text-secondary">{parsed.summary}</p>
      )}

      {parsed.body && (
        <>
          <div
            id={bodyId}
            className={cn(
              'mt-1.5 select-text whitespace-pre-wrap break-words text-label text-foreground',
              collapsible && !expanded && 'max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]',
            )}
          >
            {parsed.body}
          </div>
          {collapsible && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={bodyId}
              onClick={() => setExpanded(v => !v)}
              className="mt-1.5 inline-flex min-h-6 items-center gap-1 rounded-sm text-label-sm text-secondary hover:text-foreground -outline-offset-2"
            >
              {expanded
                ? <ChevronDown aria-hidden="true" className="size-3.5" />
                : <ChevronRight aria-hidden="true" className="size-3.5" />}
              {expanded ? t('teams.report.showLess', 'Show less') : t('teams.report.showMore', 'Show full report')}
            </button>
          )}
        </>
      )}

      {parsed.footer && (
        <p className="mt-1.5 select-text break-words text-label-sm text-secondary">{parsed.footer}</p>
      )}
    </article>
  )
}
