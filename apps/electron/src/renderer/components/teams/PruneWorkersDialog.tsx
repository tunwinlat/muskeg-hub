/**
 * PruneWorkersDialog — archive (or permanently delete) unused workers (design §12.1 item 5).
 * Lists workers never used or idle for N days (default 30, editable), all pre-checked, with a count
 * and the lifetime spend. Archive is the default; "Delete permanently" is a separate checkbox.
 * Nothing changes until the user confirms.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { failureText } from './team-messages'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { workersApi } from './workers-client'
import {
  parsePruneDays, pruneKey, pruneTotals, PRUNE_DEFAULT_DAYS, selectPruneCandidates, type PruneCandidate, type PruneInput,
} from './workers-view'
import { formatAge } from './chat/team-chat-helpers'

export interface PruneWorkersDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  teamSlug: string
  items: readonly PruneInput[]
  /** Restrict to one member's workers */
  memberId?: string
  memberName?: (memberId: string) => string
  onDone?: () => void
}

export function PruneWorkersDialog({ open, onOpenChange, workspaceId, teamSlug, items, memberId, memberName, onDone }: PruneWorkersDialogProps) {
  const { t, i18n } = useTranslation()
  const [daysText, setDaysText] = React.useState(String(PRUNE_DEFAULT_DAYS))
  const [deleteForever, setDeleteForever] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  // Unchecked ones; everything offered starts checked, including candidates that appear after a days change
  const [unchecked, setUnchecked] = React.useState<ReadonlySet<string>>(new Set())
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (!open) return
    setNow(Date.now())
    setDaysText(String(PRUNE_DEFAULT_DAYS))
    setDeleteForever(false)
    setUnchecked(new Set())
  }, [open])

  const days = parsePruneDays(daysText)
  const candidates = React.useMemo(() => selectPruneCandidates(items, now, days, memberId), [items, now, days, memberId])
  const selected = React.useMemo(() => new Set(candidates.map(pruneKey).filter(k => !unchecked.has(k))), [candidates, unchecked])
  const totals = pruneTotals(candidates, selected)

  const toggle = (c: PruneCandidate) => setUnchecked(prev => {
    const next = new Set(prev)
    const key = pruneKey(c)
    if (!next.delete(key)) next.add(key)
    return next
  })

  const confirm = async () => {
    const api = workersApi()
    if (!api || totals.count === 0) return
    setBusy(true)
    try {
      const picked = candidates.filter(c => selected.has(pruneKey(c))).map(c => ({ memberId: c.memberId, workerId: c.workerId }))
      const result = await api.pruneTeamWorkers(workspaceId, teamSlug, picked, { delete: deleteForever })
      if (!result?.success) throw new Error(failureText(t, result, t('teams.workers.prune.failed', 'Could not prune workers')))
      toast.success(deleteForever
        ? t('teams.workers.prune.deleted', { count: result.deleted, defaultValue: '{{count}} workers deleted' })
        : t('teams.workers.prune.archived', { count: result.archived, defaultValue: '{{count}} workers archived' }))
      onDone?.()
      onOpenChange(false)
    } catch (err) {
      toast.error(t('teams.workers.prune.failed', 'Could not prune workers'), { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next) }}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('teams.workers.prune.title', { count: candidates.length, defaultValue: 'Prune {{count}} unused workers' })}</DialogTitle>
          <DialogDescription>
            {t('teams.workers.prune.description', 'Workers that never ran, or have not run for the number of days below. Archived workers can be restored; deleting is permanent. Past sessions keep their transcripts either way.')}
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <Label htmlFor="prune-days" className="text-label-sm text-secondary">{t('teams.workers.prune.notUsedFor', 'Not used for')}</Label>
          <Input id="prune-days" inputMode="numeric" value={daysText} onChange={(e) => setDaysText(e.target.value)} className="w-20" />
          <span className="text-label-sm text-secondary">{t('teams.workers.prune.days', 'days')}</span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {candidates.length === 0 ? (
            <p className="py-3 text-label-sm text-tertiary">{t('teams.workers.prune.none', 'No unused workers.')}</p>
          ) : (
            <ul className="space-y-1">
              {candidates.map(c => {
                const key = pruneKey(c)
                const id = `prune-${key}`
                const age = c.lastUsedAt === undefined ? null : formatAge(now - c.lastUsedAt, i18n.language)
                return (
                  <li key={key} className="flex items-start gap-2 rounded-md px-1 py-1.5 hover:bg-fill-hover">
                    <input id={id} type="checkbox" className="mt-1 size-4" checked={selected.has(key)} onChange={() => toggle(c)} />
                    <label htmlFor={id} className="min-w-0 flex-1 text-label">
                      <span className="break-words font-medium text-foreground">{c.name}</span>
                      {memberId === undefined && memberName && <span className="text-tertiary">{` · ${memberName(c.memberId)}`}</span>}
                      <span className="block text-label-sm text-tertiary">
                        {c.reason === 'never'
                          ? t('teams.workers.neverUsed', 'Never used')
                          : t('teams.workers.lastUsed', 'Last used {{when}}', { when: age ? t('teams.activity.ago', '{{age}} ago', { age }) : t('teams.activity.justNow', 'just now') })}
                      </span>
                    </label>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {candidates.length > 0 && (
          <p className="text-label-sm text-secondary" aria-live="polite">
            {t('teams.workers.prune.selected', { count: totals.count, defaultValue: '{{count}} selected' })}
            {totals.costUsd > 0 || totals.costUnknown
              ? ` · ${t('teams.workers.prune.spent', 'lifetime spend {{cost}}', { cost: `${totals.costUnknown ? '≥ ' : ''}$${totals.costUsd.toFixed(2)}` })}`
              : ''}
          </p>
        )}

        <label className="flex items-start gap-2 text-label-sm text-secondary">
          <input type="checkbox" className="mt-0.5 size-4" checked={deleteForever} onChange={(e) => setDeleteForever(e.target.checked)} />
          <span>{t('teams.workers.prune.deleteForever', 'Delete permanently instead of archiving')}</span>
        </label>

        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>{t('teams.cancel', 'Cancel')}</Button>
          <Button variant={deleteForever ? 'danger-solid' : 'primary'} onClick={confirm} disabled={busy || totals.count === 0}>
            {deleteForever
              ? t('teams.workers.prune.confirmDelete', { count: totals.count, defaultValue: 'Delete {{count}}' })
              : t('teams.workers.prune.confirmArchive', { count: totals.count, defaultValue: 'Archive {{count}}' })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
