/**
 * OrchestratorCommandBar: the one header row of an orchestration project's space. It replaces both
 * the old project header and the orchestrator session's own chat header, so the orchestrator no
 * longer looks like a session: no status glyph, rename, labels, share or PR chip.
 *
 * Project name (h1; the orchestrator's title is always derived: "<Project> · Orchestrator") · an
 * "Orchestrator" badge · working folder · Chat | Map · Sessions · ⋯ (Project settings, Switch to
 * standard mode, Switch provider…, Start fresh orchestrator). Below 40rem (the panel container) the badge and Sessions
 * lose their text and the folder hides; name, Chat | Map and ⋯ stay.
 *
 * Tab order: back button (when on a team session) → Chat | Map → Sessions → ⋯ → window controls.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, ListTree, MoreHorizontal, Network, ArrowLeftRight, RotateCcw, Settings2, Shuffle, ChevronDown, ChevronLeft } from 'lucide-react'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { orchestratorSessionName } from '@craft-agent/shared/projects/orchestrator-name'
import { useAppShellContext } from '@/context/AppShellContext'
import { cn } from '@/lib/utils'
import { navigate, routes } from '@/lib/navigate'
import { DialogTrigger } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent, StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { PanelHeader } from '@/components/app-shell/PanelHeader'

export type SpaceView = 'chat' | 'map'

export interface OrchestratorCommandBarProps {
  project: Pick<ProjectConfig, 'name' | 'workingDirectory'>
  /** The orchestrator itself (not a team session) is what the space shows */
  onOrchestrator: boolean
  view: SpaceView
  /** An orchestrator exists: Chat | Map are enabled */
  hasOrchestrator: boolean
  onViewChange: (next: SpaceView) => void
  /** A team or member session is open in the space: shows "Back to orchestrator" */
  onBackToOrchestrator?: () => void
  drawerOpen: boolean
  drawerId: string
  onToggleDrawer: () => void
  sessionsButtonRef?: React.Ref<HTMLButtonElement>
  chatToggleRef?: React.Ref<HTMLButtonElement>
  /** Mode switch and Start fresh wait while a project call is in flight */
  busy: boolean
  onOpenSettings: () => void
  onSwitchToStandard: () => void
  onStartFresh: () => void
  /** Opens the "Switch provider…" dialog; the item is shown when given and needs a loaded orchestrator */
  onSwitchProvider?: () => void
  /**
   * The bar is the window's panel header (sidebar toggle, back button in compact mode). False when a
   * team session's own chat header sits right below it and already carries those controls.
   */
  windowControls?: boolean
  compactProjectChat?: boolean
}

const lastSegment = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path

export function OrchestratorCommandBar({
  project, onOrchestrator, view, hasOrchestrator, onViewChange, onBackToOrchestrator,
  drawerOpen, drawerId, onToggleDrawer, sessionsButtonRef, chatToggleRef,
  busy, onOpenSettings, onSwitchToStandard, onStartFresh, onSwitchProvider, windowControls = true, compactProjectChat,
}: OrchestratorCommandBarProps) {
  const { t } = useTranslation()
  const { rightSidebarButton, leadingAction, isCompactMode } = useAppShellContext()
  const title = orchestratorSessionName(project.name)
  const folder = project.workingDirectory?.trim()

  if (compactProjectChat) {
    return (
      <header data-testid="orchestrator-command-bar" className="flex min-h-13 shrink-0 items-center gap-1 border-b border-subtle px-2">
        {leadingAction ?? (
          <Button
            variant="ghost"
            className="size-11 shrink-0 p-0"
            aria-label={t('sidebar.allSessions')}
            onClick={() => navigate(routes.view.allSessions())}
          >
            <ChevronLeft aria-hidden="true" className="size-5" />
          </Button>
        )}
        <h1 aria-label={title} title={title} className="min-w-0 flex-1 truncate text-label-lg font-semibold">
          {project.name}
        </h1>
        <Button variant="ghost" className="size-11 shrink-0 p-0" aria-label={t('projectSpace.viewMap')} onClick={() => onViewChange('map')}>
          <Network aria-hidden="true" className="size-5" />
        </Button>
        <DialogTrigger asChild>
          <Button variant="ghost" className="min-h-11 min-w-11 max-w-[45%] shrink-0 px-2" aria-label={t('projectSpace.details')}>
            <span className="truncate">{t('projectSpace.details')}</span>
            <ChevronDown aria-hidden="true" className="size-4 shrink-0" />
          </Button>
        </DialogTrigger>
      </header>
    )
  }

  const titleRow = (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      {/* The accessible name is the full derived title; the badge is the visible "Orchestrator" */}
      <h1 aria-label={title} title={title} className="min-w-0 shrink truncate font-sans text-label-lg font-semibold text-foreground">
        {project.name}
      </h1>
      <span
        className="inline-flex shrink-0 items-center gap-1 rounded-md border border-subtle bg-fill-hover/50 px-1.5 py-0.5 text-label-sm font-medium text-secondary"
        title={t('orchestrator.badge')}
      >
        <Network aria-hidden="true" className="size-3" />
        <span className="@max-[40rem]/panel:sr-only">{t('orchestrator.badge')}</span>
      </span>
      {folder && (
        <span className="min-w-0 shrink-[100] truncate text-label-sm text-tertiary @max-[40rem]/panel:hidden" title={folder}>
          {lastSegment(folder)}
        </span>
      )}
      <div role="group" aria-label={t('projectSpace.viewToggle')} className="ml-1 inline-flex shrink-0 rounded-md border border-subtle p-0.5">
        <SegButton ref={chatToggleRef} pressed={onOrchestrator && view === 'chat'} onClick={() => onViewChange('chat')} disabled={!hasOrchestrator}>
          {t('projectSpace.viewChat')}
        </SegButton>
        <SegButton pressed={onOrchestrator && view === 'map'} onClick={() => onViewChange('map')} disabled={!hasOrchestrator}>
          {t('projectSpace.viewMap')}
        </SegButton>
      </div>
      {onBackToOrchestrator && (
        <Button size="sm" variant="ghost" className="shrink-0" onClick={onBackToOrchestrator}>
          <ArrowLeft aria-hidden="true" className="size-3.5" />
          <span className="@max-[40rem]/panel:sr-only">{t('projectSpace.backToOrchestrator')}</span>
        </Button>
      )}
    </div>
  )

  const actions = (
    <div className="flex items-center gap-1">
      <Button
        ref={sessionsButtonRef}
        size="sm"
        variant="ghost"
        aria-label={t('projectSpace.sessions')}
        aria-expanded={drawerOpen}
        aria-controls={drawerOpen ? drawerId : undefined}
        onClick={onToggleDrawer}
      >
        <ListTree aria-hidden="true" className="size-3.5" />
        <span className="@max-[40rem]/panel:sr-only">{t('projectSpace.sessions')}</span>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="ghost" aria-label={t('projectSpace.menu')}>
            <MoreHorizontal aria-hidden="true" className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent align="end" minWidth="min-w-[220px]">
          <StyledDropdownMenuItem onClick={onOpenSettings}>
            <Settings2 className="h-3.5 w-3.5" />
            <span className="flex-1">{t('projectSpace.projectSettings')}</span>
          </StyledDropdownMenuItem>
          <StyledDropdownMenuItem disabled={busy} onClick={onSwitchToStandard}>
            <ArrowLeftRight className="h-3.5 w-3.5" />
            <span className="flex-1">{t('orchestrator.switch.toStandard')}</span>
          </StyledDropdownMenuItem>
          {onSwitchProvider && (
            <StyledDropdownMenuItem disabled={busy || !hasOrchestrator} onClick={onSwitchProvider}>
              <Shuffle className="h-3.5 w-3.5" />
              <span className="flex-1">{t('projectSpace.switchProvider.menu')}</span>
            </StyledDropdownMenuItem>
          )}
          <StyledDropdownMenuItem disabled={busy} onClick={onStartFresh}>
            <RotateCcw className="h-3.5 w-3.5" />
            <span className="flex-1">{t('projectSpace.startFresh')}</span>
          </StyledDropdownMenuItem>
        </StyledDropdownMenuContent>
      </DropdownMenu>
    </div>
  )

  if (!windowControls) {
    // A team session's own chat header follows: it carries the window controls, this row is the project's
    return (
      <header data-testid="orchestrator-command-bar" className="flex min-h-9 shrink-0 items-center gap-2 border-b border-subtle px-3 py-1">
        {titleRow}
        {actions}
      </header>
    )
  }
  return (
    <div data-testid="orchestrator-command-bar" className="shrink-0 border-b border-subtle">
      <PanelHeader
        titleRow={titleRow}
        actions={actions}
        leadingAction={leadingAction}
        rightSidebarButton={isCompactMode && leadingAction ? undefined : rightSidebarButton}
      />
    </div>
  )
}

const SegButton = React.forwardRef<HTMLButtonElement, {
  pressed: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode
}>(function SegButton({ pressed, disabled, onClick, children }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'min-h-6 rounded px-2.5 text-label font-medium focus-visible:outline focus-visible:outline-2',
        pressed ? 'bg-fill-hover text-foreground' : 'text-tertiary hover:text-foreground',
        disabled && 'opacity-50',
      )}
    >
      {children}
    </button>
  )
})
