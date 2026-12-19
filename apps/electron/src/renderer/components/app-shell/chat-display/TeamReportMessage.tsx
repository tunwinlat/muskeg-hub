/**
 * TeamReportMessage — a delegated team member's report in the parent session (#21).
 *
 * The card itself lives in @craft-agent/ui (TeamReportCard) so the shared-session viewer renders it
 * the same way. Here it only adds the app's "Open session" navigation.
 */
import * as React from 'react'
import { TeamReportCard } from '@craft-agent/ui'
import { navigate, routes } from '@/lib/navigate'
import type { Message } from '../../../../shared/types'

type TeamReportMeta = NonNullable<Message['teamReport']>

export interface TeamReportMessageProps {
  content: string
  report: TeamReportMeta
  /** Hide the "open session" link (e.g. popover embedding) */
  compactMode?: boolean
}

export function TeamReportMessage({ content, report, compactMode }: TeamReportMessageProps) {
  const onOpenSession = React.useCallback((sessionId: string) => navigate(routes.view.allSessions(sessionId)), [])
  return <TeamReportCard content={content} report={report} onOpenSession={compactMode ? undefined : onOpenSession} />
}
