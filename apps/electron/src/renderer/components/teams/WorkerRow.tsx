/**
 * WorkerRow — one worker under a member in the team settings (docs/design/team-workers.md §12.1).
 * Name, scope (one line, full text in the tooltip), last used, use count and a state chip; the row
 * menu mirrors ProfileRow's: View / edit, Archive or Restore, Delete. State is icon + text.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Archive, ArchiveRestore, CheckCircle2, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import { IconButton } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StyledDropdownMenuContent, StyledDropdownMenuItem, StyledDropdownMenuSeparator } from '@/components/ui/styled-dropdown'
import { TeamPill } from './TeamAvatar'
import { formatAge } from './chat/team-chat-helpers'
import { lastRanOn, workerChipState, type WorkerRowData } from './workers-view'

export interface WorkerRowProps {
  worker: WorkerRowData
  now: number
  onOpen: () => void
  onArchive: () => void
  onRestore: () => void
  onDelete: () => void
  /** An update for this worker is in flight */
  busy?: boolean
}

export function WorkerRow({ worker, now, onOpen, onArchive, onRestore, onDelete, busy }: WorkerRowProps) {
  const { t, i18n } = useTranslation()
  const [menuOpen, setMenuOpen] = React.useState(false)
  const afterMenu = (action: () => void) => () => {
    setMenuOpen(false)
    requestAnimationFrame(action)
  }
  const chip = workerChipState(worker)
  const useCount = worker.stats?.useCount ?? 0
  const last = worker.stats?.lastUsedAt
  const lastText = last === undefined
    ? t('teams.workers.neverUsed', 'Never used')
    : (() => {
        const age = formatAge(now - last, i18n.language)
        return t('teams.workers.lastUsed', 'Last used {{when}}', { when: age ? t('teams.activity.ago', '{{age}} ago', { age }) : t('teams.activity.justNow', 'just now') })
      })()
  const ranOn = lastRanOn(worker)
  const meta = [
    lastText,
    t('teams.workers.useCount', { count: useCount, defaultValue: '{{count}} uses' }),
    ranOn ? t('teams.workers.lastRanOn', 'last ran on {{model}}', { model: ranOn }) : null,
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex items-center gap-1 pr-2" data-worker={worker.id}>
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-12 min-w-0 flex-1 items-start gap-3 px-3.5 py-2.5 text-left active:bg-fill-pressed hover:bg-fill-hover"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* Names and scopes are authored by an agent: plain text only */}
            <span className="text-label font-medium text-foreground break-words">{worker.name}</span>
            <WorkerChip state={chip} />
            {worker.running > 0 && (
              <TeamPill tone="accent">{t('teams.workers.runningNow', { count: worker.running, defaultValue: '{{count}} running' })}</TeamPill>
            )}
          </div>
          <p className="truncate text-label-sm text-secondary" title={worker.scope}>{worker.scope}</p>
          <p className="text-label-sm text-tertiary">{meta}</p>
        </div>
      </button>
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <IconButton
            aria-label={t('teams.workers.actionsFor', 'Actions for worker {{name}}', { name: worker.name })}
            icon={<MoreHorizontal className="size-4" />}
            disabled={busy}
          />
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent align="end">
          <StyledDropdownMenuItem onClick={afterMenu(onOpen)}>
            <Pencil className="h-3.5 w-3.5" />
            <span>{t('teams.workers.viewEdit', 'View / edit')}</span>
          </StyledDropdownMenuItem>
          {worker.status === 'archived' ? (
            <StyledDropdownMenuItem onClick={afterMenu(onRestore)}>
              <ArchiveRestore className="h-3.5 w-3.5" />
              <span>{t('teams.workers.restore', 'Restore')}</span>
            </StyledDropdownMenuItem>
          ) : (
            <StyledDropdownMenuItem onClick={afterMenu(onArchive)}>
              <Archive className="h-3.5 w-3.5" />
              <span>{t('teams.workers.archive', 'Archive')}</span>
            </StyledDropdownMenuItem>
          )}
          <StyledDropdownMenuSeparator />
          <StyledDropdownMenuItem onClick={afterMenu(onDelete)} variant="destructive">
            <Trash2 className="h-3.5 w-3.5" />
            <span>{t('teams.workers.delete', 'Delete')}</span>
          </StyledDropdownMenuItem>
        </StyledDropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function WorkerChip({ state }: { state: ReturnType<typeof workerChipState> }) {
  const { t } = useTranslation()
  if (state === 'archived') {
    return <TeamPill><Archive aria-hidden="true" className="size-3" />{t('teams.workers.state.archived', 'Archived')}</TeamPill>
  }
  return <TeamPill tone="accent"><CheckCircle2 aria-hidden="true" className="size-3" />{t('teams.workers.state.active', 'Active')}</TeamPill>
}
