/**
 * ProfileEditor — dialog to edit one team profile (or create one by hand).
 *
 * Fields: icon, name, role, description, model (connection → model), thinking level,
 * sources, skills and instructions. Fits phone/iPad widths: single column below `sm`,
 * scrollable body, actions always visible (no hover-only controls).
 *
 * Saves send only the fields the user changed since the dialog opened (diffed against an on-open
 * snapshot, not the live prop, so changes made on disk meanwhile are kept: #25); a cleared optional
 * field is sent as '' (remove).
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Crown, Trash2 } from 'lucide-react'
import type { TeamProfile, TeamSetupInfo } from '@craft-agent/shared/teams/types'
import { THINKING_LEVELS } from '@craft-agent/shared/agent/thinking-levels'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Label } from '@/components/ui/label'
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
import { cn } from '@/lib/utils'
import { useTeamSetupInfo } from './useTeamSetupInfo'
import { ChangedOnDiskBanner } from './ChangedOnDiskBanner'
import { createProfileFields, diffProfileDraft, profileProblems, toProfileDraft, unknownModelLabel, type ProfileDraft } from './editor-drafts'
import { sameFields, useEditSnapshot } from './edit-snapshot'
import { clampIcon } from './icon-input'
import { ChipPicker, Field, SetupLoadError, requiredHint } from './form-controls'
import { failureText } from './team-messages'

/** Select value meaning "not set — use the default". Radix Select can't use ''. */
const DEFAULT = '__default__'

export interface ProfileEditorProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaceId: string
  teamSlug: string
  /** Profile to edit; omit to create a new member. */
  profile?: TeamProfile
  isLead?: boolean
  /** Shown for members: make this profile the team lead. */
  onMakeLead?: () => void
  /** Shown for members: ask to delete this profile (the caller confirms). */
  onDelete?: () => void
}

export function ProfileEditor({
  open,
  onOpenChange,
  workspaceId,
  teamSlug,
  profile,
  isLead,
  onMakeLead,
  onDelete,
}: ProfileEditorProps) {
  const { t } = useTranslation()
  const isCreate = !profile
  const { info, loaded: setupLoaded, error: setupError, retry: retrySetup } = useTeamSetupInfo(workspaceId, open)
  // Radix Select portals to body (z-dropdown) which sits under the dialog (z-modal); render the
  // list into a node inside the dialog so it layers above the panel. Callback ref → re-render on attach.
  const [selectPortal, setSelectPortal] = React.useState<HTMLDivElement | null>(null)
  const live = React.useMemo(() => toProfileDraft(profile), [profile])
  // Snapshot on open: Save diffs against it, not the live prop that teams:changed updates (#25)
  const { original, draft, setDraft, changedOnDisk, reload, keepEditing } =
    useEditSnapshot<ProfileDraft>(open, live, sameFields)
  const [saving, setSaving] = React.useState(false)

  const set = <K extends keyof ProfileDraft>(key: K, value: ProfileDraft[K]) =>
    setDraft(prev => ({ ...prev, [key]: value }))

  const problems = profileProblems(draft)
  const canSave = problems.length === 0 && !saving
  const saveHintId = React.useId()

  const save = async () => {
    if (!canSave) return
    setSaving(true)
    try {
      if (isCreate) {
        const result = await window.electronAPI.addTeamProfile(workspaceId, teamSlug, createProfileFields(draft))
        if (!result?.success) throw new Error(failureText(t, result, t('teams.saveFailed', 'Could not save')))
        toast.success(t('teams.memberAdded', 'Member added'))
      } else {
        const update = diffProfileDraft(draft, original)
        if (Object.keys(update).length > 0) {
          const result = await window.electronAPI.saveTeamProfile(workspaceId, teamSlug, profile.id, update)
          if (!result?.success) throw new Error(failureText(t, result, t('teams.saveFailed', 'Could not save')))
          toast.success(t('teams.profileSaved', 'Profile saved'))
        }
      }
      onOpenChange(false)
    } catch (err) {
      toast.error(t('teams.saveFailed', 'Could not save'), {
        description: err instanceof Error ? err.message : String(err),
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!saving) onOpenChange(next) }}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col gap-0 p-0 sm:max-w-xl">
        <DialogHeader className="px-5 pt-5 pb-3 text-left">
          <DialogTitle>
            {isCreate ? t('teams.addMemberTitle', 'Add member') : t('teams.editProfileTitle', 'Edit profile')}
          </DialogTitle>
          <DialogDescription>
            {isCreate
              ? t('teams.addMemberDescription', 'Describe the new member. Leave model settings empty to use the workspace default.')
              : isLead
                ? t('teams.editLeadDescription', 'The team lead plans the work and hands tasks to members.')
                : t('teams.editMemberDescription', 'Members take tasks from the lead.')}
          </DialogDescription>
        </DialogHeader>
        {/* Portal target for in-dialog Select lists (keeps them above the dialog panel) */}
        <div ref={setSelectPortal} />
        {!isCreate && changedOnDisk && (
          <ChangedOnDiskBanner onReload={reload} onKeepEditing={keepEditing} disabled={saving} />
        )}
        {setupError && <SetupLoadError error={setupError} onRetry={retrySetup} />}

        <form
          id="team-profile-form"
          className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-5"
          onSubmit={(e) => { e.preventDefault(); void save() }}
        >
          <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-3">
            <Field label={t('teams.icon', 'Icon')}>
              {({ id }) => (
                <Input
                  id={id}
                  value={draft.icon}
                  onChange={(e) => set('icon', clampIcon(e.target.value))}
                  placeholder="🧭"
                  className="text-center"
                />
              )}
            </Field>
            <Field label={t('teams.name', 'Name')} required>
              {({ id }) => (
                <Input
                  id={id}
                  value={draft.name}
                  onChange={(e) => set('name', e.target.value)}
                  placeholder={t('teams.namePlaceholder', 'e.g. Security Lead')}
                  aria-required="true"
                  autoFocus={isCreate}
                />
              )}
            </Field>
          </div>

          <Field label={t('teams.role', 'Role')} required>
            {({ id }) => (
              <Input
                id={id}
                value={draft.role}
                onChange={(e) => set('role', e.target.value)}
                placeholder={t('teams.rolePlaceholder', 'e.g. Plans assessments and assigns work')}
                aria-required="true"
              />
            )}
          </Field>

          <Field label={t('teams.description', 'Description')}>
            {({ id }) => (
              <Input
                id={id}
                value={draft.description}
                onChange={(e) => set('description', e.target.value)}
                placeholder={t('teams.profileDescriptionPlaceholder', 'One line on this profile\'s expertise')}
              />
            )}
          </Field>

          <ModelFields
            ready={setupLoaded}
            portalContainer={selectPortal}
            info={info}
            llmConnection={draft.llmConnection}
            model={draft.model}
            thinkingLevel={draft.thinkingLevel}
            onChange={(patch) => setDraft(prev => ({ ...prev, ...patch }))}
          />

          <Field
            label={t('teams.sources', 'Sources')}
            hint={t('teams.sourcesHint', 'Enabled when this profile works.')}
            group
          >
            {({ labelId, describedBy }) => (
              <ChipPicker
                labelledBy={labelId}
                describedBy={describedBy}
                options={info.sources.map(s => ({ value: s.slug, label: s.name || s.slug }))}
                selected={draft.sources}
                onChange={(value) => set('sources', value)}
                emptyText={setupError ? t('teams.setupUnavailable', 'Not loaded.') : t('teams.noSources', 'No sources in this workspace yet.')}
              />
            )}
          </Field>

          <Field
            label={t('teams.skills', 'Skills')}
            hint={t('teams.skillsHint', 'Read before relevant work.')}
            group
          >
            {({ labelId, describedBy }) => (
              <ChipPicker
                labelledBy={labelId}
                describedBy={describedBy}
                options={info.skills.map(s => ({ value: s.slug, label: s.name || s.slug }))}
                selected={draft.skills}
                onChange={(value) => set('skills', value)}
                emptyText={setupError ? t('teams.setupUnavailable', 'Not loaded.') : t('teams.noSkills', 'No skills in this workspace yet.')}
              />
            )}
          </Field>

          <Field label={t('teams.instructions', 'Instructions')}>
            {({ id }) => (
              <Textarea
                id={id}
                value={draft.instructions}
                onChange={(e) => set('instructions', e.target.value)}
                placeholder={t('teams.instructionsPlaceholder', 'How this profile works, what it owns, what it hands back…')}
                className="min-h-40 max-h-[50dvh] font-mono text-label-sm md:text-label-sm"
              />
            )}
          </Field>

          {!isCreate && !isLead && (onMakeLead || onDelete) && (
            <div className="flex flex-wrap gap-2 border-t border-separator pt-4">
              {onMakeLead && (
                <Button type="button" variant="secondary" onClick={onMakeLead} disabled={saving}>
                  <Crown />
                  {t('teams.makeLead', 'Make lead')}
                </Button>
              )}
              {onDelete && (
                <Button type="button" variant="danger" onClick={onDelete} disabled={saving}>
                  <Trash2 />
                  {t('teams.deleteMember', 'Delete member')}
                </Button>
              )}
            </div>
          )}
        </form>

        <div className="flex items-center justify-end gap-2 border-t border-separator px-5 py-3">
          {problems.length > 0 && (
            <p id={saveHintId} className="mr-auto min-w-0 text-label-sm text-tertiary">{requiredHint(t, problems)}</p>
          )}
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={saving}>
            {t('teams.cancel', 'Cancel')}
          </Button>
          <Button type="submit" form="team-profile-form" disabled={!canSave} aria-describedby={problems.length > 0 ? saveHintId : undefined}>
            {isCreate ? t('teams.add', 'Add') : t('teams.save', 'Save')}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

/**
 * Connection → model → thinking level. Empty values mean "workspace / connection default".
 * `explicit` (team workers' assigned model) drops the "default" choices: a connection and a model
 * must be picked. `showThinking: false` hides the thinking level.
 */
export function ModelFields({
  ready,
  portalContainer,
  info,
  llmConnection,
  model,
  thinkingLevel,
  onChange,
  explicit = false,
  showThinking = true,
}: {
  info: TeamSetupInfo
  llmConnection: string
  model: string
  thinkingLevel: string
  onChange: (patch: Partial<Pick<ProfileDraft, 'llmConnection' | 'model' | 'thinkingLevel'>>) => void
  explicit?: boolean
  showThinking?: boolean
  /** Setup info loaded: until then the selects would reset a value missing from their (empty) options */
  ready: boolean
  /** Node inside the dialog to portal the select lists into (so they layer above the panel) */
  portalContainer: HTMLElement | null
}) {
  const { t } = useTranslation()
  const selectedConnection = llmConnection
    ? info.connections.find(c => c.slug === llmConnection)
    : info.connections.find(c => c.isDefault)
  const unknownConnection = !!llmConnection && !info.connections.some(c => c.slug === llmConnection)
  const models = selectedConnection?.models ?? []
  const unknownModel = !!model && !models.includes(model)

  return (
    <div className={cn('grid grid-cols-1 gap-3', showThinking ? 'sm:grid-cols-3' : 'sm:grid-cols-2')}>
      <Field label={t('teams.connection', 'Connection')}>
        {({ id }) => (
        <Select
          value={llmConnection || DEFAULT}
          disabled={!ready}
          onValueChange={(value) => {
            if (!value || !ready) return
            const slug = value === DEFAULT ? '' : value
            const next = slug ? info.connections.find(c => c.slug === slug) : info.connections.find(c => c.isDefault)
            // Keep the model only if the new connection offers it (an explicit pair always names one)
            const keep = model && next?.models.includes(model) ? model : ''
            onChange({ llmConnection: slug, model: keep || (explicit ? (next?.defaultModel ?? next?.models[0] ?? '') : '') })
          }}
        >
          <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent container={portalContainer}>
            {!explicit && <SelectItem value={DEFAULT}>{t('teams.workspaceDefault', 'Workspace default')}</SelectItem>}
            {info.connections.map(c => (
              <SelectItem key={c.slug} value={c.slug}>
                {c.name || c.slug}{c.isDefault ? ` · ${t('teams.defaultSuffix', 'default')}` : ''}
              </SelectItem>
            ))}
            {unknownConnection && (
              <SelectItem value={llmConnection}>
                {llmConnection} ({t('teams.missing', 'missing')})
              </SelectItem>
            )}
          </SelectContent>
        </Select>
        )}
      </Field>

      <Field label={t('teams.model', 'Model')}>
        {({ id }) => (
        <Select value={model || DEFAULT} disabled={!ready} onValueChange={(value) => { if (value && ready) onChange({ model: value === DEFAULT ? '' : value }) }}>
          <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent container={portalContainer}>
            {!explicit && (
              <SelectItem value={DEFAULT}>
                {selectedConnection?.defaultModel
                  ? t('teams.defaultModelNamed', 'Default ({{model}})', { model: selectedConnection.defaultModel })
                  : t('teams.defaultModel', 'Default')}
              </SelectItem>
            )}
            {models.map(m => <SelectItem key={m} value={m}>{m}</SelectItem>)}
            {/* "(missing)" only when the connection lists models and this one isn't among them; a connection that lists none can't tell */}
            {unknownModel && <SelectItem value={model}>{unknownModelLabel(model, models, t('teams.missing', 'missing'))}</SelectItem>}
          </SelectContent>
        </Select>
        )}
      </Field>

      {showThinking && <Field label={t('teams.thinking', 'Thinking')}>
        {({ id }) => (
        <Select value={thinkingLevel || DEFAULT} onValueChange={(value) => { if (value) onChange({ thinkingLevel: value === DEFAULT ? '' : value }) }}>
          <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent container={portalContainer}>
            <SelectItem value={DEFAULT}>{t('teams.defaultThinking', 'Default')}</SelectItem>
            {THINKING_LEVELS.map(level => (
              <SelectItem key={level.id} value={level.id}>{t(level.nameKey)}</SelectItem>
            ))}
          </SelectContent>
        </Select>
        )}
      </Field>}
    </div>
  )
}

