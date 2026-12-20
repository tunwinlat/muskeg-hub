/**
 * WorkerEditor — dialog to view and edit one worker profile (docs/design/team-workers.md §12.1).
 *
 * Fields: name, scope, instructions, permission mode, what it returns, sources, and the read-only
 * change log. Workers have no model of their own: the team's Worker model setting decides at every
 * task start. Saves send only the fields the user changed since the dialog opened (like the profile
 * editor), with the worker's current revision for optimistic concurrency.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { failureText } from './team-messages'
import { toast } from 'sonner'
import type { PermissionMode } from '@craft-agent/shared/agent/modes'
import type { TeamProfile, TeamSetupInfo, WorkerReturnKind } from '@craft-agent/shared/teams/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useAvailablePermissionModes } from '@/hooks/useAvailablePermissionModes'
import { Field, ChipPicker } from './form-controls'
import { ChangedOnDiskBanner } from './ChangedOnDiskBanner'
import { sameFields, useEditSnapshot } from './edit-snapshot'
import { formatAge } from './chat/team-chat-helpers'
import { workersApi } from './workers-client'
import {
  changesNewestFirst, diffWorkerDraft, toSingleLine, toWorkerDraft, validateWorkerDraft, WORKER_FIELD_LIMITS, type WorkerDraft, type WorkerRowData,
} from './workers-view'

const RETURN_KINDS: readonly WorkerReturnKind[] = ['data', 'diff', 'pass_fail']

export interface WorkerEditorProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  teamSlug: string
  /** Owning member (its profile limits the sources a worker can take) */
  member?: TeamProfile
  worker?: WorkerRowData
  setupInfo: TeamSetupInfo
  /** Called after a successful save */
  onSaved?: () => void
}

export function WorkerEditor({ open, onOpenChange, workspaceId, teamSlug, member, worker, setupInfo, onSaved }: WorkerEditorProps) {
  const { t, i18n } = useTranslation()
  const [portal, setPortal] = React.useState<HTMLDivElement | null>(null)
  const live = React.useMemo(() => toWorkerDraft(worker), [worker])
  const { original, draft, setDraft, changedOnDisk, reload, keepEditing } = useEditSnapshot<WorkerDraft>(open, live, sameFields)
  const [saving, setSaving] = React.useState(false)
  // Storage's own refusal (e.g. a rule the form doesn't know), shown in the dialog so the edit isn't lost
  const [saveError, setSaveError] = React.useState<string | null>(null)
  React.useEffect(() => { if (open) setSaveError(null) }, [open])
  const modes = useAvailablePermissionModes(draft.permissionMode)

  const problems = validateWorkerDraft(draft)
  const update = diffWorkerDraft(draft, original)
  const canSave = !!worker && problems.length === 0 && Object.keys(update).length > 0 && !saving
  const set = <K extends keyof WorkerDraft>(key: K, value: WorkerDraft[K]) => { setSaveError(null); setDraft(prev => ({ ...prev, [key]: value })) }

  const problemText: Record<(typeof problems)[number], string> = {
    'name-required': t('teams.workers.editor.nameRequired', 'Give the worker a name.'),
    'name-too-long': t('teams.workers.editor.nameTooLong', 'Names are at most {{max}} characters.', { max: WORKER_FIELD_LIMITS.name }),
    'scope-required': t('teams.workers.editor.scopeRequired', 'Describe what this worker is for.'),
    'scope-too-long': t('teams.workers.editor.scopeTooLong', 'The scope is at most {{max}} characters.', { max: WORKER_FIELD_LIMITS.scope }),
    'instructions-too-long': t('teams.workers.editor.instructionsTooLong', 'Instructions are at most {{max}} characters.', { max: WORKER_FIELD_LIMITS.instructions }),
  }

  const save = async () => {
    const api = workersApi()
    if (!canSave || !worker || !api) return
    setSaving(true)
    setSaveError(null)
    try {
      const result = await api.saveTeamWorker(workspaceId, teamSlug, worker.owner, worker.id, update, worker.revision)
      if (!result?.success) throw new Error(failureText(t, result, t('teams.saveFailed', 'Could not save')))
      toast.success(t('teams.workers.saved', 'Worker saved'))
      onSaved?.()
      onOpenChange(false)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const sourceOptions = setupInfo.sources
    .filter(s => !member || member.sources.includes(s.slug))
    .map(s => ({ value: s.slug, label: s.name || s.slug }))
  const now = Date.now()

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next) }}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="px-5 pt-5 pb-3 text-left">
          <DialogTitle>{t('teams.workers.editor.title', 'Edit worker')}</DialogTitle>
          <DialogDescription>
            {t('teams.workers.editor.description', 'A worker runs on the model chosen in the team\'s worker settings, never on its own. It never gets more access than its member.')}
          </DialogDescription>
        </DialogHeader>
        <div ref={setPortal} />
        {changedOnDisk && <ChangedOnDiskBanner onReload={reload} onKeepEditing={keepEditing} disabled={saving} />}

        <form
          id="team-worker-form"
          className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-5"
          onSubmit={(e) => { e.preventDefault(); void save() }}
        >
          <Field label={t('teams.name', 'Name')} required>
            {({ id }) => (
              <Input id={id} value={draft.name} onChange={(e) => set('name', toSingleLine(e.target.value))} maxLength={WORKER_FIELD_LIMITS.name + 20} aria-required="true" aria-invalid={problems.includes('name-required') || problems.includes('name-too-long')} />
            )}
          </Field>

          <Field label={t('teams.workers.editor.scope', 'Scope')} hint={t('teams.workers.editor.scopeHint', 'One or two sentences: the mechanical work this worker takes.')} required>
            {({ id, describedBy }) => (
              <Input id={id} aria-describedby={describedBy} value={draft.scope} onChange={(e) => set('scope', toSingleLine(e.target.value))} maxLength={WORKER_FIELD_LIMITS.scope + 20} aria-required="true" aria-invalid={problems.includes('scope-required') || problems.includes('scope-too-long')} />
            )}
          </Field>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('teams.workers.editor.mode', 'Permission mode')} hint={t('teams.workers.editor.modeHint', 'The most it may run in. It is lowered to the member\'s mode and the team ceiling at every start.')}>
              {({ id, describedBy }) => (
                <Select value={draft.permissionMode} onValueChange={(v) => { if (v) set('permissionMode', v as PermissionMode) }}>
                  <SelectTrigger id={id} aria-describedby={describedBy} className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent container={portal}>
                    {modes.map(m => <SelectItem key={m} value={m}>{t(`mode.${m}`, m)}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label={t('teams.workers.editor.returns', 'Returns')} hint={t('teams.workers.editor.returnsHint', 'The shape of its result.')}>
              {({ id, describedBy }) => (
                <Select value={draft.returns} onValueChange={(v) => { if (v) set('returns', v as WorkerReturnKind) }}>
                  <SelectTrigger id={id} aria-describedby={describedBy} className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent container={portal}>
                    {RETURN_KINDS.map(k => <SelectItem key={k} value={k}>{t(`teams.workers.returns.${k}`, k)}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
            </Field>
          </div>

          <Field label={t('teams.sources', 'Sources')} hint={t('teams.workers.editor.sourcesHint', 'Only sources the member itself has.')} group>
            {({ labelId, describedBy }) => (
              <ChipPicker
                labelledBy={labelId}
                describedBy={describedBy}
                options={sourceOptions}
                selected={draft.sources}
                onChange={(value) => set('sources', value)}
                emptyText={t('teams.workers.editor.noSources', 'The member has no sources to share.')}
              />
            )}
          </Field>

          <Field label={t('teams.instructions', 'Instructions')}>
            {({ id }) => (
              <Textarea
                id={id}
                value={draft.instructions}
                onChange={(e) => set('instructions', e.target.value)}
                className="min-h-40 max-h-[50dvh] font-mono text-label-sm md:text-label-sm"
                aria-invalid={problems.includes('instructions-too-long')}
              />
            )}
          </Field>

          {saveError && (
            <p role="alert" className="break-words text-label-sm text-destructive">
              <span className="font-medium">{t('teams.saveFailed', 'Could not save')}</span>{`: ${saveError}`}
            </p>
          )}

          {problems.length > 0 && (
            <ul role="alert" className="space-y-0.5 text-label-sm text-destructive">
              {problems.map(p => <li key={p}>{problemText[p]}</li>)}
            </ul>
          )}

          {worker && (
            <section aria-labelledby="worker-change-log" className="space-y-1.5 border-t border-separator pt-4">
              <h3 id="worker-change-log" className="text-label-sm font-medium text-secondary">{t('teams.workers.editor.changeLog', 'Change log')}</h3>
              {worker.changes.length === 0 ? (
                <p className="text-label-sm text-tertiary">{t('teams.workers.editor.noChanges', 'No changes yet.')}</p>
              ) : (
                <ul className="space-y-1.5">
                  {changesNewestFirst(worker.changes).map((c, i) => {
                    const age = formatAge(now - Date.parse(c.at), i18n.language)
                    return (
                      <li key={`${c.at}-${i}`} className="text-label-sm">
                        <span className="text-tertiary">
                          {c.by === 'user' ? t('teams.workers.changeBy.user', 'You') : t('teams.workers.changeBy.owner', 'The member')}
                          {' · '}
                          {age ? t('teams.activity.ago', '{{age}} ago', { age }) : t('teams.activity.justNow', 'just now')}
                        </span>
                        {/* Authored by an agent: plain text only */}
                        <p className="break-words text-secondary">{c.note}</p>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )}
        </form>

        <div className="flex justify-end gap-2 border-t border-separator px-5 py-3">
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={saving}>{t('teams.cancel', 'Cancel')}</Button>
          <Button type="submit" form="team-worker-form" disabled={!canSave}>{t('teams.save', 'Save')}</Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
