/**
 * ProjectSessionsDrawer: the "Sessions" list of an orchestration space. Team and member sessions
 * are grouped by team, the rest of the project's sessions (earlier chats) follow, then archived ones.
 * Opened on demand; nothing here is a main-list surface. Private sessions never appear
 * (`buildSessionDrawer` filters with isProjectScoped, whatever the unlock state). Titles are plain text.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronLeft, X } from 'lucide-react'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { getSessionTitle } from '@/utils/session'
import { cn } from '@/lib/utils'
import { formatAge, humanizeSlug } from '../teams/chat/team-chat-helpers'
import type { SessionDrawerData } from '@/utils/project-space'

export interface ProjectSessionsDrawerProps {
  id: string
  data: SessionDrawerData
  teams: readonly AgentTeam[]
  now: number
  onOpenSession: (sessionId: string) => void
  onClose: () => void
  closeRef?: React.Ref<HTMLButtonElement>
  embedded?: boolean
}

export function ProjectSessionsDrawer({ id, data, teams, now, onOpenSession, onClose, closeRef, embedded }: ProjectSessionsDrawerProps) {
  const { t } = useTranslation()
  const empty = data.teams.length === 0 && data.earlier.length === 0 && data.archived.length === 0
  return (
    <aside
      id={id}
      aria-label={t('projectSpace.sessionsTitle')}
      className={cn('flex max-w-full shrink-0 flex-col', embedded ? 'min-w-0' : 'h-full w-80 border-l border-subtle bg-background')}
      onKeyDown={embedded ? undefined : (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
    >
      <div className="flex shrink-0 items-center gap-2 px-3 py-2">
        {!embedded && <h2 className="min-w-0 flex-1 truncate text-copy font-medium text-foreground">{t('projectSpace.sessionsTitle')}</h2>}
        <button
          ref={closeRef}
          type="button"
          className={cn('inline-flex items-center justify-center rounded-md text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2', embedded ? 'size-11' : 'size-7')}
          onClick={onClose}
          aria-label={t(embedded ? 'common.back' : 'common.close')}
        >
          {embedded ? <ChevronLeft aria-hidden="true" className="size-4" /> : <X aria-hidden="true" className="size-4" />}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto pb-3">
        {empty && <p className="px-3 py-4 text-label text-tertiary">{t('projectSpace.sessionsEmpty')}</p>}
        {data.teams.length > 0 && (
          <Group title={t('projectSpace.teamSessions')}>
            {data.teams.map(group => (
              <li key={group.teamSlug}>
                <div className="px-3 pb-0.5 pt-2 text-label-sm font-medium text-secondary">
                  {teams.find(x => x.slug === group.teamSlug)?.name ?? humanizeSlug(group.teamSlug)}
                </div>
                <ul className="m-0 list-none p-0">
                  {group.sessions.map(s => <Row key={s.id} session={s} now={now} onOpen={onOpenSession} />)}
                </ul>
              </li>
            ))}
          </Group>
        )}
        {data.earlier.length > 0 && (
          <Group title={t('projectSpace.earlierSessions')}>
            {data.earlier.map(s => <Row key={s.id} session={s} now={now} onOpen={onOpenSession} />)}
          </Group>
        )}
        {data.archived.length > 0 && (
          <Group title={t('projectSpace.archivedSessions')}>
            {data.archived.map(s => <Row key={s.id} session={s} now={now} onOpen={onOpenSession} />)}
          </Group>
        )}
      </div>
    </aside>
  )
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="pt-2">
      <h3 className="px-3 pb-0.5 text-label-sm font-medium uppercase tracking-wide text-tertiary">{title}</h3>
      <ul className="m-0 list-none p-0">{children}</ul>
    </section>
  )
}

function Row({ session, now, onOpen }: { session: SessionMeta; now: number; onOpen: (id: string) => void }) {
  const { t } = useTranslation()
  const last = Math.max(session.lastMessageAt ?? 0, session.delegation?.updatedAt ?? 0, session.createdAt ?? 0)
  const age = last ? formatAge(now - last) : null
  const title = getSessionTitle(session)
  return (
    <li>
      <button
        type="button"
        className={cn(
          'flex min-h-8 w-full min-w-0 items-center gap-2 px-3 py-1 text-left text-label text-foreground',
          'hover:bg-fill-hover focus-visible:outline focus-visible:outline-2 -outline-offset-2',
        )}
        onClick={() => onOpen(session.id)}
        title={title}
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {session.isProcessing && <span className="shrink-0 text-label-sm text-accent">{t('mappedView.state.working')}</span>}
        {last > 0 && <span className="shrink-0 tabular-nums text-label-sm text-tertiary">{age ?? t('teams.activity.justNow', 'just now')}</span>}
      </button>
    </li>
  )
}
