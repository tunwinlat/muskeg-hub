/**
 * ProjectSpacePanel: the content of an orchestration project's space (docs/design/project-orchestration.md §5, §8).
 * The orchestrator is a command centre, not a chat session: one command bar (OrchestratorCommandBar),
 * the live team strip, the STATE.md ledger line, then the chat (ChatPage variant 'orchestrator').
 *
 * - Shows the orchestrator chat; a Chat | Map switch toggles the Mapped view over it.
 * - A "Sessions" drawer lists the project's other sessions on demand.
 * - A banner surfaces team/member sessions blocked on a permission prompt (they are hidden from lists).
 * - Without a live orchestrator: an empty state with "Start orchestrator".
 * - Any other session of the project opens here too (from the Map, the drawer, a link) with a
 *   "Back to orchestrator" button.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { atom, useAtom, useAtomValue } from 'jotai'
import { AlertTriangle, Network } from 'lucide-react'
import { toast } from 'sonner'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { useTeams } from '@/atoms/teams'
import { useAppShellContext } from '@/context/AppShellContext'
import { useProjectMode } from '@/hooks/useProjectMode'
import { useProjectState, useTurnCounter } from '@/hooks/useProjectState'
import { navigate, routes } from '@/lib/navigate'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { ChatPage } from '@/pages'
import { getSessionTitle } from '@/utils/session'
import { buildSessionDrawer, findOrchestrator, isOrchestratorMissing, selectProjectSessions, sessionsNeedingInput } from '@/utils/project-space'
import { MappedView } from './MappedView'
import { ProjectSessionsDrawer } from './ProjectSessionsDrawer'
import { OrchestratorCommandBar, type SpaceView } from './OrchestratorCommandBar'
import { SwitchProviderDialog } from './SwitchProviderDialog'
import { OrchestratorStrip } from './OrchestratorStrip'
import { OrchestratorLedger } from './OrchestratorLedger'
import { NeedsInputBanner } from './NeedsInputBanner'

/** Chat | Map per project, for this window (not persisted: Chat is where a project opens) */
const spaceViewAtom = atom<Record<string, SpaceView>>({})

export interface ProjectSpacePanelProps {
  project: ProjectConfig
  /** The session open in the space (undefined: the orchestrator is not selected yet) */
  sessionId?: string
}

export function ProjectSpacePanel({ project, sessionId }: ProjectSpacePanelProps) {
  const { t } = useTranslation()
  const { activeWorkspaceId, pendingPermissions } = useAppShellContext()
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const teams = useTeams(activeWorkspaceId)
  const { busy, setMode, startOrchestrator, startFresh, replaceMissingOrchestrator } = useProjectMode()
  const [views, setViews] = useAtom(spaceViewAtom)
  const view = views[project.id] ?? 'chat'
  const setView = (next: SpaceView) => setViews(prev => ({ ...prev, [project.id]: next }))

  const orchestrator = findOrchestrator(project, metaMap)
  const orchestratorId = orchestrator?.id
  const orchestratorLost = isOrchestratorMissing(project, metaMap)
  const onOrchestrator = !!orchestratorId && (!sessionId || sessionId === orchestratorId)
  const shownSessionId = sessionId ?? orchestratorId
  // A team or member session is open: it brings its own chat header
  const teamSessionOpen = !!sessionId && sessionId !== orchestratorId

  const [switchOpen, setSwitchOpen] = React.useState(false)
  const [drawerOpen, setDrawerOpen] = React.useState(false)
  const drawerId = React.useId()
  const sessionsButtonRef = React.useRef<HTMLButtonElement>(null)
  const drawerCloseRef = React.useRef<HTMLButtonElement>(null)
  const chatToggleRef = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => { if (drawerOpen) drawerCloseRef.current?.focus() }, [drawerOpen])
  const closeDrawer = () => { setDrawerOpen(false); sessionsButtonRef.current?.focus() }

  const now = useMinuteClock()
  const drawerData = React.useMemo(
    () => buildSessionDrawer(selectProjectSessions(metaMap.values(), project.id, { includeArchived: true }), orchestratorId),
    [metaMap, project.id, orchestratorId],
  )

  // Hidden team/member sessions waiting on a permission prompt (not the orchestrator: its prompt is in the chat)
  const blocked = React.useMemo(
    () => sessionsNeedingInput(metaMap.values(), project.id, id => (pendingPermissions.get(id)?.length ?? 0) > 0)
      .filter(s => s.id !== orchestratorId),
    [metaMap, project.id, pendingPermissions, orchestratorId],
  )

  const open = (id: string) => {
    setDrawerOpen(false)
    navigate(routes.view.projectSpace(project.slug, id))
  }
  const toOrchestrator = (next: SpaceView) => {
    setView(next)
    if (!onOrchestrator) navigate(routes.view.projectSpace(project.slug))
  }

  // Lossless: the server keeps the orchestrator session, so switching back resumes the same chat
  const switchToStandard = async () => {
    if (await setMode(project, 'standard')) toast.success(t('orchestrator.switch.toStandardDone'))
  }

  const isFreshOrchestrator = !!orchestrator && !orchestrator.messageCount && !orchestrator.lastMessageRole && !orchestrator.lastFinalMessageId

  return (
    <div className="@container/panel flex h-full min-h-0 flex-col">
      <OrchestratorCommandBar
        project={project}
        onOrchestrator={onOrchestrator}
        view={view}
        hasOrchestrator={!!orchestratorId}
        onViewChange={toOrchestrator}
        onBackToOrchestrator={!onOrchestrator && orchestratorId ? () => navigate(routes.view.projectSpace(project.slug)) : undefined}
        drawerOpen={drawerOpen}
        drawerId={drawerId}
        onToggleDrawer={() => (drawerOpen ? closeDrawer() : setDrawerOpen(true))}
        sessionsButtonRef={sessionsButtonRef}
        chatToggleRef={chatToggleRef}
        busy={busy}
        onOpenSettings={() => navigate(routes.view.projects(project.slug))}
        onSwitchToStandard={() => void switchToStandard()}
        onStartFresh={() => void startFresh(project)}
        onSwitchProvider={orchestratorId ? () => setSwitchOpen(true) : undefined}
        // A team session below has its own chat header, which already carries the window controls
        windowControls={!teamSessionOpen}
      />

      <SwitchProviderDialog
        project={project}
        open={switchOpen && !!orchestratorId}
        onOpenChange={setSwitchOpen}
        // The old orchestrator is archived: a route that still names it would show it as a team session
        onSwitched={() => { if (sessionId && sessionId === orchestratorId) navigate(routes.view.projectSpace(project.slug)) }}
      />

      <NeedsInputBanner sessions={blocked.map(s => ({ id: s.id, title: getSessionTitle(s) }))} onOpen={open} />

      {orchestratorLost && sessionId && (
        <LostOrchestratorNotice compact busy={busy} onReplace={() => void replaceMissingOrchestrator(project)} />
      )}

      {orchestratorId && onOrchestrator && isFreshOrchestrator && view === 'chat' && (
        <p className="shrink-0 border-b border-subtle px-3 py-1 text-label-sm text-tertiary">{t('projectSpace.idleHint')}</p>
      )}

      {orchestrator && onOrchestrator && view === 'chat' && (
        <>
          <OrchestratorStrip
            project={project}
            orchestratorSessionId={orchestrator.id}
            onOpenSession={open}
            onOpenMap={() => setView('map')}
          />
          <ConnectedLedger project={project} orchestrator={orchestrator} />
        </>
      )}

      <div className="flex min-h-0 flex-1">
        <div className={cn('min-h-0 min-w-0 flex-1')}>
          {orchestratorLost && !sessionId ? (
            <LostOrchestratorNotice busy={busy} onReplace={() => void replaceMissingOrchestrator(project)} />
          ) : !orchestratorId && !sessionId ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <Network aria-hidden="true" className="size-6 text-tertiary" />
              <div className="text-copy font-medium text-foreground">{t('projectSpace.orchestratorMissing')}</div>
              <p className="max-w-sm text-label text-secondary">{t('projectSpace.orchestratorMissingDesc')}</p>
              <Button variant="primary" disabled={busy} onClick={() => void startOrchestrator(project)}>
                {t('projectSpace.startOrchestrator')}
              </Button>
            </div>
          ) : onOrchestrator && view === 'map' && orchestratorId ? (
            <MappedView
              project={project}
              orchestratorSessionId={orchestratorId}
              onOpenOrchestrator={() => setView('chat')}
              onEscape={() => chatToggleRef.current?.focus()}
            />
          ) : shownSessionId ? (
            <ChatPage key={shownSessionId} sessionId={shownSessionId} variant={shownSessionId === orchestratorId ? 'orchestrator' : 'session'} />
          ) : null}
        </div>
        {drawerOpen && (
          <ProjectSessionsDrawer
            id={drawerId}
            data={drawerData}
            teams={teams}
            now={now}
            onOpenSession={open}
            onClose={closeDrawer}
            closeRef={drawerCloseRef}
          />
        )}
      </div>
    </div>
  )
}

/**
 * The project names an orchestrator chat that couldn't be loaded (its files may be damaged). Nothing
 * was replaced; the user decides. Announced as an alert so a screen reader hears it on arrival.
 */
function LostOrchestratorNotice({ compact, busy, onReplace }: { compact?: boolean; busy: boolean; onReplace: () => void }) {
  const { t } = useTranslation()
  const button = (
    <Button variant={compact ? 'secondary' : 'primary'} size={compact ? 'sm' : undefined} disabled={busy} onClick={onReplace}>
      {t('projectSpace.replaceMissing')}
    </Button>
  )
  if (compact) {
    return (
      <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-subtle bg-warning/10 px-3 py-1.5 text-label">
        <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-warning" />
        <span className="min-w-0 flex-1 text-secondary">{t('projectSpace.orchestratorLostDesc')}</span>
        {button}
      </div>
    )
  }
  return (
    <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
      <AlertTriangle aria-hidden="true" className="size-6 text-warning" />
      <div className="text-copy font-medium text-foreground">{t('projectSpace.orchestratorLost')}</div>
      <p className="max-w-sm text-label text-secondary">{t('projectSpace.orchestratorLostDesc')}</p>
      {button}
    </div>
  )
}

/** STATE.md under the strip: read on mount and whenever the orchestrator finishes a turn. */
function ConnectedLedger({ project, orchestrator }: { project: ProjectConfig; orchestrator: { isProcessing?: boolean } }) {
  const { activeWorkspaceId } = useAppShellContext()
  const turns = useTurnCounter(orchestrator.isProcessing)
  const state = useProjectState(activeWorkspaceId, project.slug, turns)
  return <OrchestratorLedger state={state} />
}

function useMinuteClock(): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}
