/**
 * AgentTeamsSettingsPage
 *
 * Workspace Agent Teams: a list of team cards with an "Add team" button that opens the popup
 * chat (EditPopover 'add-team', which runs on the workspace's default model). Selecting a team
 * shows TeamDetail, where profiles (lead + members) are edited.
 *
 * Teams live in {workspaceRoot}/teams/{slug}/ and are kept current by `useTeams`.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle, ChevronRight, Plus, Sparkles } from 'lucide-react'
import { Spinner } from '@craft-agent/ui'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { HeaderMenu } from '@/components/ui/HeaderMenu'
import { Button } from '@/components/ui/button'
import { EditPopover, getEditConfig } from '@/components/ui/EditPopover'
import { useAppShellContext, useActiveWorkspace } from '@/context/AppShellContext'
import { SettingsPage, SettingsSection, SettingsCard } from '@/components/settings'
import { settingsUI } from '@/components/settings/SettingsUIConstants'
import { TeamAvatar, TeamPill, teamPopoverWidth } from '@/components/teams/TeamAvatar'
import { TeamDetail } from '@/components/teams/TeamDetail'
import { useTeamsState } from '@/atoms/teams'
import { routes } from '@/lib/navigate'
import type { DetailsPageMeta } from '@/lib/navigation-registry'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'teams',
}

export default function AgentTeamsSettingsPage() {
  const { t } = useTranslation()
  const { activeWorkspaceId } = useAppShellContext()
  const activeWorkspace = useActiveWorkspace()
  const { teams, loading, error, reload } = useTeamsState(activeWorkspaceId)
  const [selectedSlug, setSelectedSlug] = React.useState<string | null>(null)

  // Leave the detail view when switching workspace or when the team disappears (deleted on disk)
  React.useEffect(() => { setSelectedSlug(null) }, [activeWorkspaceId])
  const selectedTeam = selectedSlug ? teams.find(team => team.slug === selectedSlug) : undefined

  const rootPath = activeWorkspace?.rootPath || ''
  const headerMenu = <HeaderMenu route={routes.view.settings('teams')} />

  if (selectedTeam && activeWorkspaceId) {
    return (
      <SettingsPage title={t('settings.teams.title', 'Agent Teams')} actions={headerMenu}>
        <TeamDetail workspaceId={activeWorkspaceId} team={selectedTeam} onBack={() => setSelectedSlug(null)} />
      </SettingsPage>
    )
  }

  const addTeamButton = (variant: 'primary' | 'secondary') =>
    rootPath ? (
      <EditPopover
        align="end"
        width={teamPopoverWidth()}
        trigger={
          <Button variant={variant} size={variant === 'primary' ? 'md' : 'sm'}>
            {variant === 'primary' ? <Sparkles /> : <Plus />}
            {t('teams.addTeam', 'Add team')}
          </Button>
        }
        {...getEditConfig('add-team', rootPath)}
      />
    ) : null

  return (
    <SettingsPage
      title={t('settings.teams.title', 'Agent Teams')}
      description={t('settings.teams.description', 'Teams of agent profiles: a lead and members')}
      actions={headerMenu}
    >
      {error && teams.length === 0 ? (
        // A failed request is not "no teams": say so and let the user retry
        <SettingsSection title={t('teams.teamsSection', 'Teams')}>
          <SettingsCard className="px-3.5 py-3">
            <div role="alert" className="flex flex-wrap items-center gap-2 text-label-sm text-destructive">
              <AlertTriangle aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{t('teams.loadFailed', 'Could not load teams: {{error}}', { error })}</span>
              <Button variant="secondary" size="sm" onClick={reload}>{t('teams.retry', 'Retry')}</Button>
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : loading && teams.length === 0 ? (
        // Not answered yet: don't flash the "About Agent Teams" empty state
        <SettingsSection title={t('teams.teamsSection', 'Teams')}>
          <SettingsCard className="px-3.5 py-3">
            <div role="status" className="flex items-center gap-2 text-label-sm text-secondary">
              <Spinner className="text-label-sm" />
              {t('teams.loading', 'Loading teams…')}
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : teams.length === 0 ? (
        <SettingsSection title={t('teams.aboutTitle', 'About Agent Teams')}>
          <SettingsCard className="px-3.5 py-3">
            <div className={settingsUI.prose}>
              <p>
                {t('teams.aboutText1', 'An Agent Team is a group of agent profiles: a team lead who plans the work and hands tasks to members with their own expertise.')}
              </p>
              <p>
                {t('teams.aboutText2', 'Each profile has its own model, thinking level, instructions, sources and skills, so the right agent does each part of a job.')}
              </p>
              <p>
                {t('teams.aboutText3', 'Describe the team you need, for example "Create a cyber security team", and the agent sets it up. You can edit every profile afterwards.')}
              </p>
            </div>
            <div className="mt-3">{addTeamButton('primary')}</div>
          </SettingsCard>
        </SettingsSection>
      ) : (
        <SettingsSection
          title={t('teams.teamsSection', 'Teams')}
          action={addTeamButton('secondary')}
        >
          <SettingsCard>
            {teams.map(team => (
              <TeamRow key={team.slug} team={team} onOpen={() => setSelectedSlug(team.slug)} />
            ))}
          </SettingsCard>
        </SettingsSection>
      )}
    </SettingsPage>
  )
}

function TeamRow({ team, onOpen }: { team: AgentTeam; onOpen: () => void }) {
  const { t } = useTranslation()
  const lead = team.profiles.find(p => p.id === team.lead)
  const memberCount = team.profiles.filter(p => p.id !== team.lead).length
  const issueCount = team.issues?.length ?? 0

  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex min-h-14 w-full items-center gap-3 px-3.5 py-3 text-left hover:bg-fill-hover active:bg-fill-pressed"
    >
      <TeamAvatar icon={team.icon} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-label font-medium text-foreground break-words">{team.name}</span>
          {issueCount > 0 && (
            <TeamPill tone="warning">
              <AlertTriangle className="size-3" />
              {t('teams.issueCount', '{{count}} issues', { count: issueCount })}
            </TeamPill>
          )}
        </div>
        {team.description && (
          <p className="line-clamp-2 text-label-sm text-secondary break-words">{team.description}</p>
        )}
        <p className="mt-0.5 truncate text-label-sm text-tertiary">
          {lead
            ? t('teams.leadLabel', 'Lead: {{name}}', { name: lead.name })
            : t('teams.noLeadShort', 'No lead')}
          {' · '}
          {t('teams.memberCount', '{{count}} members', { count: memberCount })}
        </p>
      </div>
      <ChevronRight className="size-4 shrink-0 text-tertiary" />
    </button>
  )
}
