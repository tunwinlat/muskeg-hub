/**
 * ProjectsListPanel
 *
 * Workspace-scoped project list shown in the navigator slot when the Projects
 * sidebar item is active. Mirrors the lightweight skeleton of
 * SkillsListPanel / AutomationsListPanel — no multi-select / drag-drop in v1.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { FolderKanban, MessageSquare, Network, Plus, RotateCcw, Shuffle, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { useAtomValue } from 'jotai'
import { cn } from '@/lib/utils'
import { useProjectMode } from '@/hooks/useProjectMode'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { canSwitchProvider } from '@/utils/project-space'
import { SwitchProviderDialog } from '@/components/projects/SwitchProviderDialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { EntityRow } from '@/components/ui/entity-row'
import { EntityListEmptyScreen } from '@/components/ui/entity-list-empty'
import { useMenuComponents, ContextMenuProvider } from '@/components/ui/menu-context'
import {
  ContextMenu,
  ContextMenuTrigger,
  StyledContextMenuContent,
} from '@/components/ui/styled-context-menu'
import type { LoadedProject } from '@craft-agent/shared/projects/types'

export interface ProjectsListPanelProps {
  projects: LoadedProject[]
  workspaceId: string
  onProjectClick: (slug: string) => void
  onAddProject?: () => void
  /** Open this project's space (by project id). */
  onJumpToSessions?: (projectId: string) => void
  selectedProjectSlug?: string | null
  className?: string
}

export function ProjectsListPanel({
  projects,
  workspaceId,
  onProjectClick,
  onAddProject,
  onJumpToSessions,
  selectedProjectSlug,
  className,
}: ProjectsListPanelProps) {
  const { t } = useTranslation()
  const { setMode, startFresh } = useProjectMode()
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const [switchSlug, setSwitchSlug] = React.useState<string | null>(null)
  const switchProject = switchSlug ? projects.find(p => p.config.slug === switchSlug)?.config : undefined

  const handleDelete = React.useCallback(async (project: LoadedProject) => {
    // Deleting a project rm -rf's its folder + all assets, so confirm first — mirrors the
    // ProjectInfoPage delete (shares the same wording key) instead of deleting on a single click.
    if (!window.confirm(t('projectInfo.deleteConfirm', { name: project.config.name }))) return
    try {
      await window.electronAPI.deleteProject(workspaceId, project.config.slug)
      toast.success(t('projectsList.deleted', { name: project.config.name }))
    } catch (err) {
      console.error('[ProjectsListPanel] Failed to delete project:', err)
      // The server refuses while a team task of the project is running; show its reason
      toast.error(t('projectsList.deleteFailed'), { description: err instanceof Error ? err.message : undefined })
    }
  }, [workspaceId, t])

  if (projects.length === 0) {
    return (
      <div className={cn('flex flex-col flex-1 min-h-0', className)}>
        <EntityListEmptyScreen
          icon={<FolderKanban />}
          title={t('projectsList.empty')}
          description={t('projectsList.emptyDescription')}
        >
          {onAddProject && (
            <button
              type="button"
              onClick={onAddProject}
              className="inline-flex items-center gap-1 h-control px-2.5 text-label font-medium rounded-md bg-raised shadow-elev-1 state-overlay motion-press"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('projectsList.addProject')}
            </button>
          )}
        </EntityListEmptyScreen>
      </div>
    )
  }

  return (
    <div className={cn('flex flex-col flex-1 min-h-0', className)}>
      <ScrollArea className="flex-1">
        <div className="pb-2" data-list-role="projects">
          <div className="pt-1">
            {projects.map((project, index) => (
              <ProjectRow
                key={project.config.slug}
                project={project}
                isSelected={selectedProjectSlug === project.config.slug}
                isFirst={index === 0}
                onClick={() => onProjectClick(project.config.slug)}
                onDelete={() => handleDelete(project)}
                onJumpToSessions={onJumpToSessions ? () => onJumpToSessions(project.config.id) : undefined}
                orchestration={project.config.mode === 'orchestration'}
                onToggleMode={() => void setMode(project.config, project.config.mode === 'orchestration' ? 'standard' : 'orchestration')}
                onStartFresh={() => void startFresh(project.config)}
                onSwitchProvider={canSwitchProvider(project.config, metaMap) ? () => setSwitchSlug(project.config.slug) : undefined}
              />
            ))}
          </div>
        </div>
      </ScrollArea>
      {switchProject && (
        <SwitchProviderDialog project={switchProject} open onOpenChange={(open) => { if (!open) setSwitchSlug(null) }} />
      )}
    </div>
  )
}

interface ProjectRowProps {
  project: LoadedProject
  isSelected: boolean
  isFirst: boolean
  onClick: () => void
  onDelete: () => void
  onJumpToSessions?: () => void
  orchestration: boolean
  onToggleMode: () => void
  onStartFresh: () => void
  onSwitchProvider?: () => void
}

function ProjectRow({ project, isSelected, isFirst, onClick, onDelete, onJumpToSessions, orchestration, onToggleMode, onStartFresh, onSwitchProvider }: ProjectRowProps) {
  const config = project.config
  const subtitle = config.description?.trim() || config.workingDirectory || ''

  return (
    <ContextMenu modal={true}>
      <ContextMenuTrigger asChild>
        <div>
          <EntityRow
            showSeparator={!isFirst}
            separatorClassName="pl-10 pr-4"
            isSelected={isSelected}
            onMouseDown={(e: React.MouseEvent) => {
              if (e.button === 0) onClick()
            }}
            icon={<FolderKanban className="h-3.5 w-3.5 text-foreground/60" />}
            title={config.name}
            subtitle={subtitle}
          />
        </div>
      </ContextMenuTrigger>
      <StyledContextMenuContent>
        <ContextMenuProvider>
          <ProjectRowMenu onDelete={onDelete} onJumpToSessions={onJumpToSessions} orchestration={orchestration} onToggleMode={onToggleMode} onStartFresh={onStartFresh} onSwitchProvider={onSwitchProvider} />
        </ContextMenuProvider>
      </StyledContextMenuContent>
    </ContextMenu>
  )
}

function ProjectRowMenu({ onDelete, onJumpToSessions, orchestration, onToggleMode, onStartFresh, onSwitchProvider }: {
  onDelete: () => void
  onJumpToSessions?: () => void
  orchestration: boolean
  onToggleMode: () => void
  onStartFresh: () => void
  onSwitchProvider?: () => void
}) {
  const { t } = useTranslation()
  const { MenuItem, Separator } = useMenuComponents()
  return (
    <>
      {onJumpToSessions && (
        <>
          <MenuItem onClick={onJumpToSessions}>
            <MessageSquare className="h-3.5 w-3.5" />
            <span className="flex-1">{t('projectsList.jumpToSessions')}</span>
          </MenuItem>
          <Separator />
        </>
      )}
      <MenuItem onClick={onToggleMode}>
        <Network className="h-3.5 w-3.5" />
        <span className="flex-1">{t(orchestration ? 'projectInfo.orchestrationDisable' : 'projectInfo.orchestrationEnable')}</span>
      </MenuItem>
      {orchestration && onSwitchProvider && (
        <MenuItem onClick={onSwitchProvider}>
          <Shuffle className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectSpace.switchProvider.menu')}</span>
        </MenuItem>
      )}
      {orchestration && (
        <MenuItem onClick={onStartFresh}>
          <RotateCcw className="h-3.5 w-3.5" />
          <span className="flex-1">{t('projectSpace.startFresh')}</span>
        </MenuItem>
      )}
      <Separator />
      <MenuItem onClick={onDelete} variant="destructive">
        <Trash2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t('projectsList.delete')}</span>
      </MenuItem>
    </>
  )
}
