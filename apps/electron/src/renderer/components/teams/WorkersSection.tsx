/**
 * WorkersSection — team settings for workers (docs/design/team-workers.md §12.1, as amended by the
 * contract: no model allowlist, the team picks Auto or one Assigned model).
 *
 * 1. Toggle "Let members create workers" (off by default; writes `workers.enabled`).
 * 2. Worker model: Auto (a cheaper model on each member's own connection) or Assigned (one
 *    connection + model).
 * 3. Max permission mode, and the three caps with defaults as placeholders and ceilings in the error.
 * 4. Per-member tier status: workers must run on a strictly lower tier than their member.
 * 5. Workers per member (View / edit, Archive / Restore, Delete), Prune unused.
 *
 * Config saves go through `saveTeam(workspace, slug, { workers })`; worker edits through the
 * workers RPCs. Controls are disabled while a save is in flight (no duplicate submits), and stale
 * `teams:listWorkers` responses are dropped (useTeamWorkers).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { AlertTriangle, CheckCircle2, ChevronRight, Scissors } from 'lucide-react'
import type { PermissionMode } from '@craft-agent/shared/agent/modes'
import type { AgentTeam, TeamWorkersConfig } from '@craft-agent/shared/teams/types'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SettingsSection, SettingsCard, SettingsToggle } from '@/components/settings'
import { SettingsRadioGroup, SettingsRadioCard } from '@/components/settings/SettingsRadioGroup'
import { useAvailablePermissionModes } from '@/hooks/useAvailablePermissionModes'
import { cn } from '@/lib/utils'
import { ModelFields } from './ProfileEditor'
import { SetupLoadError } from './form-controls'
import { WorkerRow } from './WorkerRow'
import { WorkerEditor } from './WorkerEditor'
import { PruneWorkersDialog } from './PruneWorkersDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { useTeamSetupInfo } from './useTeamSetupInfo'
import { useTeamWorkers, type TeamWorkersState } from './useTeamWorkers'
import { failureText, translateTeamMessage } from './team-messages'
import { workersApi } from './workers-client'
import {
  assignedModelStatus, CAP_KEYS, capInputValue, effectiveWorkersConfig, memberTierRows, parseCapInput, selectPruneCandidates,
  WORKERS_CAP_CEILINGS, WORKERS_DEFAULT_CONFIG, PRUNE_DEFAULT_DAYS, type CapKey, type CapProblem, type WorkerRowData,
} from './workers-view'

export interface WorkersSectionProps {
  workspaceId: string
  team: AgentTeam
  /** From `useTeamWorkers`; TeamDetail owns the hook so the delete-member dialog can use the counts too */
  workers: TeamWorkersState
}

export function WorkersSection({ workspaceId, team, workers }: WorkersSectionProps) {
  const { t } = useTranslation()
  const { info, loading, error, unsupported, reload } = workers
  const { info: setup, loaded: setupLoaded, error: setupError, retry: retrySetup } = useTeamSetupInfo(workspaceId, true)
  // Saved config: the live team (follows teams:changed), else what the server reports
  const config = effectiveWorkersConfig(team.workers ?? info?.config)
  const enabled = config.enabled
  const [saving, setSaving] = React.useState(false)
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => { setNow(Date.now()) }, [info])

  const members = React.useMemo(() => team.profiles.filter(p => p.id !== team.lead), [team.profiles, team.lead])
  const memberName = React.useCallback((id: string) => team.profiles.find(p => p.id === id)?.name ?? id, [team.profiles])

  const saveConfig = async (patch: Partial<TeamWorkersConfig>): Promise<boolean> => {
    if (saving) return false
    setSaving(true)
    try {
      const result = await window.electronAPI.saveTeam(workspaceId, team.slug, { workers: { ...config, ...patch } })
      if (!result?.success) throw new Error(failureText(t, result, t('teams.saveFailed', 'Could not save')))
      return true
    } catch (err) {
      toast.error(t('teams.saveFailed', 'Could not save'), { description: err instanceof Error ? err.message : String(err) })
      return false
    } finally {
      setSaving(false)
    }
  }

  if (unsupported) return null

  const pruneItems = (info?.members ?? []).flatMap(m => m.workers.map(worker => ({ memberId: m.memberId, worker })))
  const pruneCount = selectPruneCandidates(pruneItems, now, PRUNE_DEFAULT_DAYS).length
  const totalWorkers = pruneItems.length

  return (
    <SettingsSection
      title={t('teams.workers.section', 'Workers')}
      description={t('teams.workers.sectionDescription', 'Workers are cheaper, short-task helpers a member creates for mechanical, easy-to-check work. They never get more access than their member.')}
    >
      <SettingsCard>
        <SettingsToggle
          label={t('teams.workers.enable', 'Let members create workers')}
          description={t('teams.workers.enableDescription', 'Off by default. Existing workers are kept while this is off.')}
          checked={enabled}
          disabled={saving}
          onCheckedChange={(checked) => { void saveConfig({ enabled: checked }) }}
        />
      </SettingsCard>

      {/* Settings stay visible while workers are off, dimmed and inert; their values are kept */}
      <div className={cn('space-y-4', !enabled && 'opacity-60')} aria-disabled={!enabled || undefined}>
        <ModelPicker config={config} setup={setup} setupLoaded={setupLoaded} setupError={setupError} onRetrySetup={retrySetup} disabled={!enabled || saving} onSave={saveConfig} />
        <LimitsCard config={config} disabled={!enabled || saving} onSave={saveConfig} />
      </div>

      {enabled && (
        <MemberStatus
          config={config}
          connections={setup.connections}
          setupLoaded={setupLoaded}
          rows={memberTierRows(info?.members ?? [])}
          memberName={memberName}
        />
      )}

      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-label-sm text-destructive">
          <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 break-words">{t('teams.workers.loadFailed', 'Could not load workers: {{error}}', { error })}</span>
          <Button variant="secondary" size="sm" onClick={reload}>{t('teams.workers.retry', 'Retry')}</Button>
        </div>
      )}

      {info && info.issues.length > 0 && (
        <SettingsCard className="px-3.5 py-3">
          <ul className="space-y-1.5">
            {info.issues.map((issue, i) => (
              <li key={i} className="flex gap-2 text-label-sm text-destructive">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span className="break-words">{translateTeamMessage(t, info.issueCodes?.[i], issue)}</span>
              </li>
            ))}
          </ul>
        </SettingsCard>
      )}

      <WorkerLists
        workspaceId={workspaceId}
        team={team}
        members={members}
        info={info}
        loading={loading && !info}
        enabled={enabled}
        maxPerMember={config.maxPerMember}
        now={now}
        totalWorkers={totalWorkers}
        pruneCount={pruneCount}
        memberName={memberName}
        setup={setup}
        onChanged={reload}
      />
    </SettingsSection>
  )
}

// ── Worker model + permission mode ──────────────────────────────────────────

function ModelPicker({ config, setup, setupLoaded, setupError, onRetrySetup, disabled, onSave }: {
  config: TeamWorkersConfig
  setupError: string | null
  onRetrySetup: () => void
  setup: ReturnType<typeof useTeamSetupInfo>['info']
  setupLoaded: boolean
  disabled: boolean
  onSave: (patch: Partial<TeamWorkersConfig>) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const modes = useAvailablePermissionModes(config.maxPermissionMode)
  const assigned = config.model.mode === 'assigned' ? config.model : undefined
  // The Assigned pair being picked, before it is complete and saved
  const [draft, setDraft] = React.useState<{ connection: string; model: string }>({ connection: assigned?.connection ?? '', model: assigned?.model ?? '' })
  React.useEffect(() => { if (assigned) setDraft({ connection: assigned.connection, model: assigned.model }) }, [assigned?.connection, assigned?.model]) // eslint-disable-line react-hooks/exhaustive-deps
  const status = assignedModelStatus(config, setup.connections)

  const chooseAssigned = () => {
    if (assigned) return
    const conn = setup.connections.find(c => c.isDefault) ?? setup.connections[0]
    const pair = { connection: conn?.slug ?? '', model: conn?.defaultModel ?? conn?.models[0] ?? '' }
    setDraft(pair)
    if (pair.connection && pair.model) void onSave({ model: { mode: 'assigned', ...pair } })
  }

  return (
    <div className="space-y-2">
      <div id="workers-model-label" className="text-label-sm font-medium text-secondary">{t('teams.workers.model', 'Worker model')}</div>
      <fieldset disabled={disabled} className="contents">
        <SettingsRadioGroup value={config.model.mode} onValueChange={(v) => { if (v === 'auto') { if (config.model.mode !== 'auto') void onSave({ model: { mode: 'auto' } }) } else chooseAssigned() }}>
          <SettingsRadioCard
            value="auto"
            label={t('teams.workers.modelAuto', 'Auto (default)')}
            description={t('teams.workers.modelAutoDescription', "Picks a cheaper model on each member's own connection, below the member's tier.")}
            disabled={disabled}
          />
          <SettingsRadioCard
            value="assigned"
            label={t('teams.workers.modelAssigned', 'Assigned')}
            description={t('teams.workers.modelAssignedDescription', 'One connection and model for every worker. Members whose own model is not above it can\'t use workers.')}
            disabled={disabled}
            expandedContent={config.model.mode === 'assigned' ? (
              <div className="space-y-2 px-3.5 pb-3 pl-10">
                {setupError && <SetupLoadError error={setupError} onRetry={onRetrySetup} className="" />}
                <ModelFields
                  ready={setupLoaded}
                  portalContainer={null}
                  info={setup}
                  llmConnection={draft.connection}
                  model={draft.model}
                  thinkingLevel=""
                  explicit
                  showThinking={false}
                  onChange={(patch) => {
                    const next = { connection: patch.llmConnection ?? draft.connection, model: patch.model ?? draft.model }
                    setDraft(next)
                    if (next.connection && next.model && (next.connection !== assigned?.connection || next.model !== assigned?.model)) {
                      void onSave({ model: { mode: 'assigned', ...next } })
                    }
                  }}
                />
                {status !== 'ok' && (
                  <p role="alert" className="flex gap-2 text-label-sm text-destructive">
                    <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                    <span>{status === 'connection-missing'
                      ? t('teams.workers.assignedConnectionMissing', 'Assigned model no longer configured: the connection "{{name}}" is gone. Members can\'t use workers until you pick another.', { name: assigned?.connection ?? '' })
                      : t('teams.workers.assignedModelMissing', 'Assigned model no longer configured: "{{model}}" is not offered by its connection any more. Members can\'t use workers until you pick another.', { model: assigned?.model ?? '' })}</span>
                  </p>
                )}
              </div>
            ) : undefined}
          />
        </SettingsRadioGroup>
      </fieldset>

      <SettingsCard>
        <div className="flex flex-wrap items-center gap-3 px-3.5 py-3">
          <div className="min-w-0 flex-1">
            <Label htmlFor="workers-max-mode" className="text-label font-medium text-foreground">{t('teams.workers.maxMode', 'Max permission mode')}</Label>
            <p className="text-label-sm text-tertiary">{t('teams.workers.maxModeDescription', "The most a worker may run in. It is also capped by the member's own mode.")}</p>
          </div>
          <Select value={config.maxPermissionMode} disabled={disabled} onValueChange={(v) => { if (v && v !== config.maxPermissionMode) void onSave({ maxPermissionMode: v as PermissionMode }) }}>
            <SelectTrigger id="workers-max-mode" className="w-40"><SelectValue /></SelectTrigger>
            <SelectContent>
              {modes.map(m => <SelectItem key={m} value={m}>{t(`mode.${m}`, m)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </SettingsCard>
    </div>
  )
}

// ── Caps ─────────────────────────────────────────────────────────────────────

const CAP_LABEL: Record<CapKey, [string, string]> = {
  maxPerMember: ['teams.workers.capPerMember', 'Max workers per member'],
  maxConcurrentPerMember: ['teams.workers.capConcurrentMember', 'Max worker tasks at once per member'],
  maxConcurrentPerTeam: ['teams.workers.capConcurrentTeam', 'Max worker tasks at once per team'],
}

function LimitsCard({ config, disabled, onSave }: {
  config: TeamWorkersConfig
  disabled: boolean
  onSave: (patch: Partial<TeamWorkersConfig>) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const [text, setText] = React.useState<Record<CapKey, string>>(() => Object.fromEntries(CAP_KEYS.map(k => [k, capInputValue(config, k)])) as Record<CapKey, string>)
  // Follow the saved value when it changes from elsewhere (disk edit, another window)
  React.useEffect(() => {
    setText(Object.fromEntries(CAP_KEYS.map(k => [k, capInputValue(config, k)])) as Record<CapKey, string>)
  }, [config.maxPerMember, config.maxConcurrentPerMember, config.maxConcurrentPerTeam]) // eslint-disable-line react-hooks/exhaustive-deps

  const problems = Object.fromEntries(CAP_KEYS.map(k => [k, parseCapInput(text[k], k).problem])) as Record<CapKey, CapProblem | undefined>
  const problemText = (p: CapProblem) => p.kind === 'ceiling'
    ? t('teams.workers.capCeiling', 'At most {{ceiling}}.', { ceiling: p.ceiling })
    : t('teams.workers.capInteger', 'Enter a whole number, 1 or more.')

  const commit = (key: CapKey) => {
    const parsed = parseCapInput(text[key], key)
    if (parsed.problem) return
    const next = parsed.value ?? WORKERS_DEFAULT_CONFIG[key]
    if (next !== config[key]) void onSave({ [key]: next })
  }

  return (
    <SettingsCard>
      <div className="grid grid-cols-1 gap-3 px-3.5 py-3 sm:grid-cols-3">
        {CAP_KEYS.map(key => {
          const id = `workers-cap-${key}`
          const problem = problems[key]
          return (
            <div key={key} className="space-y-1.5">
              <Label htmlFor={id} className="text-label-sm font-medium text-secondary">{t(CAP_LABEL[key][0], CAP_LABEL[key][1])}</Label>
              <Input
                id={id}
                inputMode="numeric"
                value={text[key]}
                disabled={disabled}
                placeholder={String(WORKERS_DEFAULT_CONFIG[key])}
                aria-invalid={problem ? true : undefined}
                aria-describedby={`${id}-hint`}
                onChange={(e) => setText(prev => ({ ...prev, [key]: e.target.value }))}
                onBlur={() => commit(key)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(key) } }}
              />
              <p id={`${id}-hint`} role={problem ? 'alert' : undefined} className={cn('text-label-sm', problem ? 'text-destructive' : 'text-tertiary')}>
                {problem ? problemText(problem) : t('teams.workers.capHint', 'Default {{default}}, up to {{ceiling}}.', { default: WORKERS_DEFAULT_CONFIG[key], ceiling: WORKERS_CAP_CEILINGS[key] })}
              </p>
            </div>
          )
        })}
      </div>
    </SettingsCard>
  )
}

// ── Per-member tier status ──────────────────────────────────────────────────

function MemberStatus({ config, connections, setupLoaded, rows, memberName }: {
  config: TeamWorkersConfig
  connections: ReturnType<typeof useTeamSetupInfo>['info']['connections']
  setupLoaded: boolean
  rows: ReturnType<typeof memberTierRows>
  memberName: (id: string) => string
}) {
  const { t } = useTranslation()
  const assignedProblem = setupLoaded && assignedModelStatus(config, connections) !== 'ok'
  if (rows.length === 0 && !assignedProblem) return null
  return (
    <SettingsCard className="px-3.5 py-3">
      <h3 className="mb-1.5 text-label-sm font-medium text-secondary">{t('teams.workers.tierStatus', 'Which members can use workers')}</h3>
      {assignedProblem && (
        <p role="alert" className="mb-1.5 flex gap-2 text-label-sm text-destructive">
          <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{t('teams.workers.assignedGone', 'Assigned model no longer configured. Pick another model above.')}</span>
        </p>
      )}
      <ul className="space-y-1.5">
        {rows.map(row => (
          <li key={row.memberId} data-tier-ok={row.ok} className={cn('flex gap-2 text-label-sm', row.ok ? 'text-secondary' : 'text-destructive')}>
            {row.ok
              ? <CheckCircle2 aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-tertiary" />
              : <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />}
            <span className="min-w-0 break-words">
              <span className="font-medium">{memberName(row.memberId)}</span>
              {': '}
              {row.ok
                ? (row.workerModel
                    ? t('teams.workers.tierOk', 'workers use {{model}}', { model: row.workerModel.model })
                    : t('teams.workers.tierOkNoModel', 'can use workers'))
                // The server's own wording; the fallback covers a refusal without text
                : (row.message ?? t('teams.workers.tierRefused', "can't use workers"))}
            </span>
          </li>
        ))}
      </ul>
    </SettingsCard>
  )
}

// ── Worker lists ─────────────────────────────────────────────────────────────

function WorkerLists({ workspaceId, team, members, info, loading, enabled, maxPerMember, now, totalWorkers, pruneCount, memberName, setup, onChanged }: {
  workspaceId: string
  team: AgentTeam
  members: AgentTeam['profiles']
  info: ReturnType<typeof useTeamWorkers>['info']
  loading: boolean
  enabled: boolean
  maxPerMember: number
  now: number
  totalWorkers: number
  pruneCount: number
  memberName: (id: string) => string
  setup: ReturnType<typeof useTeamSetupInfo>['info']
  onChanged: () => void
}) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState<ReadonlySet<string>>(new Set())
  const [editing, setEditing] = React.useState<{ memberId: string; workerId: string } | null>(null)
  const [deleting, setDeleting] = React.useState<{ memberId: string; worker: WorkerRowData } | null>(null)
  const [pruneFor, setPruneFor] = React.useState<{ memberId?: string } | null>(null)
  const [busyId, setBusyId] = React.useState<string | null>(null)

  const byMember = new Map((info?.members ?? []).map(m => [m.memberId, m]))
  // Members that exist, then folders of members that don't (their workers were archived with them)
  const memberIds = [...members.map(m => m.id), ...[...byMember.keys()].filter(id => !members.some(m => m.id === id) && byMember.get(id)!.workers.length > 0)]
  const pruneItems = (info?.members ?? []).flatMap(m => m.workers.map(worker => ({ memberId: m.memberId, worker })))
  const editingWorker = editing ? byMember.get(editing.memberId)?.workers.find(w => w.id === editing.workerId) : undefined

  const setStatus = async (memberId: string, worker: WorkerRowData, status: 'active' | 'archived') => {
    const api = workersApi()
    if (!api || busyId) return
    setBusyId(worker.id)
    try {
      const result = await api.saveTeamWorker(workspaceId, team.slug, memberId, worker.id, { status }, worker.revision)
      if (!result?.success) throw new Error(failureText(t, result, t('teams.saveFailed', 'Could not save')))
      toast.success(status === 'archived' ? t('teams.workers.archived', 'Worker archived') : t('teams.workers.restored', 'Worker restored'))
      onChanged()
    } catch (err) {
      toast.error(t('teams.saveFailed', 'Could not save'), { description: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusyId(null)
    }
  }

  const remove = async () => {
    const api = workersApi()
    if (!api || !deleting) return
    const result = await api.deleteTeamWorker(workspaceId, team.slug, deleting.memberId, deleting.worker.id)
    if (!result?.success) {
      const fallback = t('teams.workers.deleteFailed', 'Could not delete the worker')
      toast.error(fallback, { description: failureText(t, result, fallback) })
      return
    }
    toast.success(t('teams.workers.deleted', 'Worker deleted'))
    onChanged()
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 flex-1 text-label-sm font-medium text-secondary">{t('teams.workers.listTitle', 'Workers by member')}</h3>
        <Button variant="secondary" size="sm" disabled={totalWorkers === 0} onClick={() => setPruneFor({})}>
          <Scissors />
          {pruneCount > 0
            ? t('teams.workers.pruneCount', { count: pruneCount, defaultValue: 'Prune unused ({{count}})' })
            : t('teams.workers.prune.button', 'Prune unused')}
        </Button>
      </div>

      {loading && <p role="status" className="text-label-sm text-tertiary">{t('teams.workers.loading', 'Loading workers…')}</p>}

      {!loading && totalWorkers === 0 && (
        <p className="text-label-sm text-tertiary">
          {enabled
            ? t('teams.workers.empty', 'No workers yet. A member creates one when it has repeatable, mechanical work to hand off.')
            : t('teams.workers.emptyDisabled', 'Workers are off. Turn them on above and members can create their own.')}
        </p>
      )}

      {memberIds.map(memberId => {
        const mi = byMember.get(memberId)
        const workers = mi?.workers ?? []
        if (workers.length === 0 && !enabled) return null
        const active = workers.filter(w => w.status === 'active').length
        const isOpen = open.has(memberId)
        const listId = `workers-of-${memberId}`
        const atCap = active >= maxPerMember
        return (
          <SettingsCard key={memberId}>
            <div className="flex items-center gap-2 pr-2">
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={listId}
                disabled={workers.length === 0}
                onClick={() => setOpen(prev => { const next = new Set(prev); if (!next.delete(memberId)) next.add(memberId); return next })}
                className="flex min-h-11 min-w-0 flex-1 items-center gap-2 px-3.5 py-2 text-left hover:bg-fill-hover disabled:hover:bg-transparent"
              >
                <ChevronRight aria-hidden="true" className={cn('size-4 shrink-0 text-tertiary transition-transform motion-reduce:transition-none', isOpen && 'rotate-90')} />
                <span className="min-w-0 flex-1 break-words text-label font-medium text-foreground">{memberName(memberId)}</span>
                <span className={cn('shrink-0 text-label-sm tabular-nums', atCap ? 'text-destructive' : 'text-tertiary')}>
                  {t('teams.workers.countOf', 'Workers {{active}} of {{max}}', { active, max: maxPerMember })}
                </span>
              </button>
              {atCap && (
                <Button variant="secondary" size="sm" onClick={() => setPruneFor({ memberId })}>{t('teams.workers.prune.button', 'Prune unused')}</Button>
              )}
            </div>
            {isOpen && (
              <div id={listId}>
                {workers.map(worker => (
                  <WorkerRow
                    key={worker.id}
                    worker={worker}
                    now={now}
                    busy={busyId === worker.id}
                    onOpen={() => setEditing({ memberId, workerId: worker.id })}
                    onArchive={() => void setStatus(memberId, worker, 'archived')}
                    onRestore={() => void setStatus(memberId, worker, 'active')}
                    onDelete={() => setDeleting({ memberId, worker })}
                  />
                ))}
              </div>
            )}
          </SettingsCard>
        )
      })}

      <WorkerEditor
        open={!!editingWorker}
        onOpenChange={(o) => { if (!o) setEditing(null) }}
        workspaceId={workspaceId}
        teamSlug={team.slug}
        member={editing ? team.profiles.find(p => p.id === editing.memberId) : undefined}
        worker={editingWorker}
        setupInfo={setup}
        onSaved={onChanged}
      />

      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => { if (!o) setDeleting(null) }}
        title={t('teams.workers.deleteTitle', 'Delete worker {{name}}?', { name: deleting?.worker.name ?? '' })}
        description={t('teams.workers.deleteDescription', "The worker's file and usage stats are removed. This can't be undone. Past sessions keep their transcripts.")}
        confirmLabel={t('teams.workers.delete', 'Delete')}
        onConfirm={remove}
      />

      <PruneWorkersDialog
        open={!!pruneFor}
        onOpenChange={(o) => { if (!o) setPruneFor(null) }}
        workspaceId={workspaceId}
        teamSlug={team.slug}
        items={pruneItems}
        memberId={pruneFor?.memberId}
        memberName={memberName}
        onDone={onChanged}
      />
    </div>
  )
}
