/**
 * TeamEditDialog — edit a team's name, description, icon, lead and charter.
 * Saves only the fields the user changed since the dialog opened (diffed against an on-open snapshot,
 * not the live prop, so changes made on disk meanwhile are kept: #25). A cleared icon is sent as ''.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { ChangedOnDiskBanner } from './ChangedOnDiskBanner'
import { diffTeamDraft, teamProblems, toTeamDraft, type TeamDraft } from './editor-drafts'
import { sameFields, useEditSnapshot } from './edit-snapshot'
import { clampIcon } from './icon-input'
import { failureText } from './team-messages'
import { Field, requiredHint } from './form-controls'

export function TeamEditDialog({
  open,
  onOpenChange,
  workspaceId,
  team,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  team: AgentTeam
}) {
  const { t } = useTranslation()
  const live = React.useMemo(() => toTeamDraft(team), [team])
  // Snapshot on open: Save diffs against it, not the live prop that teams:changed updates (#25)
  const { original, draft, setDraft, changedOnDisk, reload, keepEditing } =
    useEditSnapshot<TeamDraft>(open, live, sameFields)
  const [saving, setSaving] = React.useState(false)
  // Portal the lead select into the dialog so it layers above the panel (see ProfileEditor)
  const [selectPortal, setSelectPortal] = React.useState<HTMLDivElement | null>(null)

  const problems = teamProblems(draft)
  const canSave = problems.length === 0 && !saving
  const saveHintId = React.useId()

  const save = async () => {
    if (!canSave) return
    const update = diffTeamDraft(draft, original)
    if (Object.keys(update).length === 0) { onOpenChange(false); return }
    setSaving(true)
    try {
      const result = await window.electronAPI.saveTeam(workspaceId, team.slug, update)
      if (!result?.success) throw new Error(failureText(t, result, t('teams.saveFailed', 'Could not save')))
      toast.success(t('teams.teamSaved', 'Team saved'))
      onOpenChange(false)
    } catch (err) {
      toast.error(t('teams.saveFailed', 'Could not save'), {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setSaving(false)
    }
  }

  const leadIsKnown = team.profiles.some(p => p.id === draft.lead)

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next) }}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="px-5 pt-5 pb-3 text-left">
          <DialogTitle>{t('teams.editTeamTitle', 'Edit team')}</DialogTitle>
          <DialogDescription>
            {t('teams.editTeamDescription', 'The charter tells every profile the team\'s mission and how it works together.')}
          </DialogDescription>
        </DialogHeader>
        <div ref={setSelectPortal} />
        {changedOnDisk && <ChangedOnDiskBanner onReload={reload} onKeepEditing={keepEditing} disabled={saving} />}

        <form
          id="team-edit-form"
          className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-5"
          onSubmit={(e) => { e.preventDefault(); void save() }}
        >
          <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3">
            <Field label={t('teams.icon', 'Icon')}>
              {({ id }) => (
                <Input
                  id={id}
                  value={draft.icon}
                  onChange={(e) => setDraft(d => ({ ...d, icon: clampIcon(e.target.value) }))}
                  placeholder="🛡️"
                  className="text-center"
                />
              )}
            </Field>
            <Field label={t('teams.name', 'Name')} required>
              {({ id }) => (
                <Input id={id} value={draft.name} onChange={(e) => setDraft(d => ({ ...d, name: e.target.value }))} aria-required="true" />
              )}
            </Field>
          </div>

          <Field label={t('teams.description', 'Description')}>
            {({ id }) => (
              <Input
                id={id}
                value={draft.description}
                onChange={(e) => setDraft(d => ({ ...d, description: e.target.value }))}
                placeholder={t('teams.teamDescriptionPlaceholder', 'What this team does')}
              />
            )}
          </Field>

          <Field label={t('teams.lead', 'Team lead')}>
            {({ id }) => (
            <Select value={draft.lead} onValueChange={(lead) => setDraft(d => ({ ...d, lead }))}>
              <SelectTrigger id={id} className="w-full"><SelectValue placeholder={t('teams.leadPlaceholder', 'Select a lead')} /></SelectTrigger>
              <SelectContent container={selectPortal}>
                {team.profiles.map(p => (
                  <SelectItem key={p.id} value={p.id}>{p.icon ? `${p.icon} ` : ''}{p.name}</SelectItem>
                ))}
                {!leadIsKnown && draft.lead && (
                  <SelectItem value={draft.lead}>{draft.lead} ({t('teams.missing', 'missing')})</SelectItem>
                )}
              </SelectContent>
            </Select>
            )}
          </Field>

          <Field label={t('teams.charter', 'Charter')}>
            {({ id }) => (
              <Textarea
                id={id}
                value={draft.charter}
                onChange={(e) => setDraft(d => ({ ...d, charter: e.target.value }))}
                placeholder={t('teams.charterPlaceholder', 'Mission, how the team works, hand-off norms…')}
                className="min-h-40 max-h-[50dvh] font-mono text-label-sm md:text-label-sm"
              />
            )}
          </Field>
        </form>

        <div className="flex items-center justify-end gap-2 border-t border-separator px-5 py-3">
          {problems.length > 0 && (
            <p id={saveHintId} className="mr-auto min-w-0 text-label-sm text-tertiary">{requiredHint(t, problems)}</p>
          )}
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={saving}>
            {t('teams.cancel', 'Cancel')}
          </Button>
          <Button type="submit" form="team-edit-form" disabled={!canSave} aria-describedby={problems.length > 0 ? saveHintId : undefined}>
            {t('teams.save', 'Save')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
