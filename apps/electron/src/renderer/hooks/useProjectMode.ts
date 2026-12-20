/**
 * useProjectMode — switch a project between standard and orchestration mode, (re)start its
 * orchestrator and start a fresh one. The server owns the orchestrator session: entering
 * orchestration (again) ensures `orchestratorSessionId` points at a live session, and broadcasts
 * `projects:changed`, which refreshes the sidebar and the space (no optimistic state here).
 * A busy guard keeps a double click from submitting twice.
 */
import { useCallback, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import type { ProjectConfig, ProjectMode, ReplaceOrchestratorOptions, ReplaceOrchestratorResult } from '@craft-agent/shared/projects/types'
import { useAppShellContext } from '@/context/AppShellContext'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { isOrchestratorMissing } from '@/utils/project-space'
import type { ElectronAPI } from '../../shared/types'

type ProjectApi = Pick<ElectronAPI, 'setProjectMode' | 'replaceProjectOrchestrator'>

/**
 * "Start fresh orchestrator" call. The server archives the old chat and creates the new one on the
 * previous orchestrator's connection, model and thinking level (no handoff note: the user asked for a
 * clean start). An orchestrator that can't be loaded has nothing to archive or inherit from: the
 * server is told to replace it.
 */
export async function runStartFresh(api: ProjectApi, workspaceId: string, slug: string, orchestratorMissing: boolean): Promise<ReplaceOrchestratorResult | undefined> {
  if (orchestratorMissing) {
    await api.setProjectMode(workspaceId, slug, 'orchestration', { replaceMissingOrchestrator: true })
    return
  }
  return api.replaceProjectOrchestrator(workspaceId, slug, { handoff: false })
}

/** The connection, model and thinking level a "Switch provider…" moves the orchestrator to. */
export type SwitchProviderChoice = Required<Pick<ReplaceOrchestratorOptions, 'llmConnection' | 'model' | 'thinkingLevel'>>

/** "Switch provider…" call: archive + recreate on the chosen values, with a handoff note. */
export async function runSwitchProvider(api: ProjectApi, workspaceId: string, slug: string, choice: SwitchProviderChoice): Promise<ReplaceOrchestratorResult> {
  return api.replaceProjectOrchestrator(workspaceId, slug, {
    llmConnection: choice.llmConnection,
    model: choice.model,
    thinkingLevel: choice.thinkingLevel,
    handoff: true,
  })
}

export function unmovedPlatformNames(platforms?: string[]): string[] {
  const names = new Map([['telegram', 'Telegram'], ['whatsapp', 'WhatsApp'], ['lark', 'Lark']])
  return [...new Set((platforms ?? []).map(id => names.get(id) ?? id))]
}

export interface UseProjectModeResult {
  busy: boolean
  /** Resolves true when the server accepted the change; errors are shown as a toast. */
  setMode: (project: Pick<ProjectConfig, 'slug'>, mode: ProjectMode) => Promise<boolean>
  /** Empty state: (re)enter orchestration, which creates an orchestrator when none is live. */
  startOrchestrator: (project: Pick<ProjectConfig, 'slug'>) => Promise<boolean>
  /**
   * "Start fresh orchestrator": after a confirmation, the server archives the current orchestrator
   * (it stays readable under Sessions) and creates a new one on the same connection, model and
   * thinking level. When the orchestrator session can't be loaded there is nothing to archive or
   * inherit: the server is told to replace it.
   */
  startFresh: (project: Pick<ProjectConfig, 'slug' | 'orchestratorSessionId'>) => Promise<boolean>
  /**
   * "Switch provider…" (confirmed in its dialog): the server archives the current orchestrator and
   * creates the new one on the chosen connection, model and thinking level, with a handoff note.
   * Refusals (running delegations, a mid-turn orchestrator, an unknown connection) come back as a toast.
   */
  switchProvider: (project: Pick<ProjectConfig, 'slug'>, choice: SwitchProviderChoice) => Promise<boolean>
  /**
   * Orphaned project (its orchestrator chat couldn't be loaded): after a confirmation, ask the server
   * to create a new orchestrator in its place. Nothing else is touched.
   */
  replaceMissingOrchestrator: (project: Pick<ProjectConfig, 'slug'>) => Promise<boolean>
}

export function useProjectMode(): UseProjectModeResult {
  const { t } = useTranslation()
  const { activeWorkspaceId } = useAppShellContext()
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)

  const guarded = useCallback(async (failureKey: string, work: (workspaceId: string) => Promise<void>): Promise<boolean> => {
    if (!activeWorkspaceId || busyRef.current) return false
    busyRef.current = true
    setBusy(true)
    try {
      await work(activeWorkspaceId)
      return true
    } catch (err) {
      console.error('[useProjectMode] failed:', err)
      toast.error(t(failureKey), { description: err instanceof Error ? err.message : undefined })
      return false
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [activeWorkspaceId, t])

  const setMode = useCallback(
    (project: Pick<ProjectConfig, 'slug'>, mode: ProjectMode) =>
      guarded('projectInfo.orchestrationFailed', async ws => { await window.electronAPI.setProjectMode(ws, project.slug, mode) }),
    [guarded],
  )

  const startOrchestrator = useCallback(
    (project: Pick<ProjectConfig, 'slug'>) =>
      guarded('projectSpace.startFailed', async ws => { await window.electronAPI.setProjectMode(ws, project.slug, 'orchestration') }),
    [guarded],
  )

  const setModeReplacing = useCallback(
    (ws: string, slug: string) =>
      window.electronAPI.setProjectMode(ws, slug, 'orchestration', { replaceMissingOrchestrator: true }),
    [],
  )

  const warnUnmoved = useCallback((result?: ReplaceOrchestratorResult) => {
    const platforms = unmovedPlatformNames(result?.unmovedMessagingPlatforms)
    if (platforms.length) toast.warning(t('projectSpace.messagingDisconnected', { platforms: platforms.join(', ') }), { duration: Infinity })
  }, [t])

  const startFresh = useCallback(
    async (project: Pick<ProjectConfig, 'slug' | 'orchestratorSessionId'>) => {
      if (!window.confirm(`${t('projectSpace.startFreshTitle')}\n\n${t('projectSpace.startFreshDesc')}`)) return false
      return guarded('projectSpace.startFailed', async ws => {
        warnUnmoved(await runStartFresh(window.electronAPI, ws, project.slug, isOrchestratorMissing(project, metaMap)))
      })
    },
    [guarded, t, metaMap, warnUnmoved],
  )

  const switchProvider = useCallback(
    (project: Pick<ProjectConfig, 'slug'>, choice: SwitchProviderChoice) =>
      guarded('projectSpace.switchProvider.failed', async ws => { warnUnmoved(await runSwitchProvider(window.electronAPI, ws, project.slug, choice)) }),
    [guarded, warnUnmoved],
  )

  const replaceMissingOrchestrator = useCallback(
    async (project: Pick<ProjectConfig, 'slug'>) => {
      if (!window.confirm(`${t('projectSpace.replaceMissingTitle')}\n\n${t('projectSpace.replaceMissingConfirmDesc')}`)) return false
      return guarded('projectSpace.startFailed', async ws => { await setModeReplacing(ws, project.slug) })
    },
    [guarded, t, setModeReplacing],
  )

  return { busy, setMode, startOrchestrator, startFresh, switchProvider, replaceMissingOrchestrator }
}
