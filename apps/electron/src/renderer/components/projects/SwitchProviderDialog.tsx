/**
 * SwitchProviderDialog — "Switch provider…" for a project's orchestrator (issue #192).
 *
 * Connection + model + thinking level, preselected with the current orchestrator's values, using the
 * same fields as the team editors (ModelFields). The server archives the current orchestrator chat
 * (it stays readable) and creates the new one on the chosen values with a handoff note. Confirm stays
 * disabled until the choice differs from the current one, while delegations are running (the server
 * check is authoritative) and while the call is in flight.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { useAtomValue } from 'jotai'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { DEFAULT_THINKING_LEVEL, type ThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { useAppShellContext } from '@/context/AppShellContext'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { ModelFields } from '@/components/teams/ProfileEditor'
import { useTeamSetupInfo } from '@/components/teams/useTeamSetupInfo'
import { useProjectMode } from '@/hooks/useProjectMode'
import { findOrchestrator, providerChoiceChanged, runningDelegationIds, type ProviderChoice } from '@/utils/project-space'

export interface SwitchProviderDialogProps {
  project: ProjectConfig
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Called after the server accepted the switch (the dialog closes itself) */
  onSwitched?: () => void
}

/** Mounted only while open: the connection lists load per open and the draft starts fresh every time. */
export function SwitchProviderDialog(props: SwitchProviderDialogProps) {
  return props.open ? <SwitchProviderDialogBody {...props} /> : null
}

function SwitchProviderDialogBody({ project, onOpenChange, onSwitched }: SwitchProviderDialogProps) {
  const { t } = useTranslation()
  const { activeWorkspaceId, sessionOptions } = useAppShellContext()
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const { busy, switchProvider } = useProjectMode()
  const { info, loaded, error, retry } = useTeamSetupInfo(activeWorkspaceId, true)
  // Radix Select portals to body, which sits under the dialog: render the lists into a node inside it
  const [portal, setPortal] = React.useState<HTMLDivElement | null>(null)

  const orchestrator = findOrchestrator(project, metaMap)
  const running = React.useMemo(() => runningDelegationIds(metaMap.values(), project.id), [metaMap, project.id])

  // The orchestrator's own values; a session on the workspace default has none stored, so resolve them
  const current = React.useMemo<ProviderChoice>(() => {
    const connection = info.connections.find(c => c.slug === orchestrator?.llmConnection) ?? info.connections.find(c => c.isDefault)
    return {
      llmConnection: orchestrator?.llmConnection || connection?.slug || '',
      model: orchestrator?.model || connection?.defaultModel || connection?.models[0] || '',
      thinkingLevel: (orchestrator && sessionOptions.get(orchestrator.id)?.thinkingLevel) || DEFAULT_THINKING_LEVEL,
    }
  }, [info, orchestrator, sessionOptions])

  // Snapshot the draft once, when the connection lists have arrived: a live update of the
  // orchestrator's metadata must not overwrite what the user is choosing
  const [draft, setDraft] = React.useState<ProviderChoice | null>(null)
  React.useEffect(() => {
    if (loaded && !draft) setDraft(current)
  }, [loaded, draft, current])

  const choice = draft ?? current
  const changed = providerChoiceChanged(current, choice)
  const canConfirm = loaded && !error && !!orchestrator && changed && running.length === 0 && !busy

  const confirm = async () => {
    if (!canConfirm) return
    if (await switchProvider(project, { ...choice, thinkingLevel: choice.thinkingLevel as ThinkingLevel })) {
      onOpenChange(false)
      onSwitched?.()
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!busy) onOpenChange(next) }}>
      <DialogContent className="sm:max-w-xl" data-testid="switch-provider-dialog">
        <DialogHeader>
          <DialogTitle>{t('projectSpace.switchProvider.title')}</DialogTitle>
          <DialogDescription>{t('projectSpace.switchProvider.desc')}</DialogDescription>
        </DialogHeader>

        {/* Portal target for in-dialog Select lists (keeps them above the dialog panel) */}
        <div ref={setPortal} />

        {error && (
          <p role="alert" className="flex items-center gap-2 text-label-sm text-destructive">
            <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1">{t('projectSpace.switchProvider.loadFailed')}</span>
            <Button type="button" size="sm" variant="secondary" onClick={retry}>{t('projectSpace.switchProvider.retry')}</Button>
          </p>
        )}

        <ModelFields
          ready={loaded && !error && !busy}
          portalContainer={portal}
          info={info}
          llmConnection={choice.llmConnection}
          model={choice.model}
          thinkingLevel={choice.thinkingLevel}
          explicit
          onChange={(patch) => setDraft({
            llmConnection: patch.llmConnection ?? choice.llmConnection,
            model: patch.model ?? choice.model,
            // The select only offers known levels. "Default" resolves to the app's default level: the choice is always a concrete level
            thinkingLevel: patch.thinkingLevel === undefined ? choice.thinkingLevel : (patch.thinkingLevel || DEFAULT_THINKING_LEVEL),
          })}
        />

        {running.length > 0 && (
          <p role="alert" className="flex gap-2 text-label-sm text-warning">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
            <span>{t('projectSpace.switchProvider.running')}</span>
          </p>
        )}

        <DialogFooter>
          <Button type="button" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
            {t('teams.cancel', 'Cancel')}
          </Button>
          <Button type="button" variant="primary" onClick={() => void confirm()} disabled={!canConfirm} aria-busy={busy}>
            {busy ? t('projectSpace.switchProvider.switching') : t('projectSpace.switchProvider.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
