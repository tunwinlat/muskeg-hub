/**
 * TeamDetail — one Agent Team inside the Agent Teams settings page.
 *
 * Shows the team header, issues, charter, the lead and member cards. Profiles open in
 * ProfileEditor; members can be added by hand or through the popup chat (add-team-member).
 * Every action is a visible tap target (iPad/phone friendly, nothing hover-only).
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import {
  AlertTriangle,
  ChevronLeft,
  Crown,
  MoreHorizontal,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
} from 'lucide-react'
import type { AgentTeam, TeamProfile } from '@craft-agent/shared/teams/types'
import { Button, IconButton } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import {
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import { EditPopover, getEditConfig } from '@/components/ui/EditPopover'
import { failureText, teamIssueTexts } from './team-messages'
import { SettingsSection, SettingsCard } from '@/components/settings'
import { settingsUI } from '@/components/settings/SettingsUIConstants'
import { TeamAvatar, TeamPill, teamPopoverWidth } from './TeamAvatar'
import { ProfileEditor } from './ProfileEditor'
import { TeamEditDialog } from './TeamEditDialog'
import { ConfirmDialog } from './ConfirmDialog'
import { WorkersSection } from './WorkersSection'
import { useTeamWorkers } from './useTeamWorkers'
import { memberWorkerCount } from './workers-view'

export interface TeamDetailProps {
  workspaceId: string
  team: AgentTeam
  onBack: () => void
}

type EditorState = { mode: 'edit'; profileId: string } | { mode: 'create' } | null

export function TeamDetail({ workspaceId, team, onBack }: TeamDetailProps) {
  const { t } = useTranslation()
  const [editor, setEditor] = React.useState<EditorState>(null)
  const [teamDialogOpen, setTeamDialogOpen] = React.useState(false)
  const [deleteProfileId, setDeleteProfileId] = React.useState<string | null>(null)
  const [deleteTeamOpen, setDeleteTeamOpen] = React.useState(false)
  const [makeLeadId, setMakeLeadId] = React.useState<string | null>(null)

  const lead = team.profiles.find(p => p.id === team.lead)
  const members = team.profiles.filter(p => p.id !== team.lead)
  const editingProfile = editor?.mode === 'edit' ? team.profiles.find(p => p.id === editor.profileId) : undefined
  const makingLead = makeLeadId ? team.profiles.find(p => p.id === makeLeadId) : undefined
  const deletingProfile = deleteProfileId ? team.profiles.find(p => p.id === deleteProfileId) : undefined
  const addMemberConfig = getEditConfig('add-team-member', team.path)
  // Reloads when the team changes on disk (teams:changed replaces `team`)
  const workers = useTeamWorkers(workspaceId, team.slug, team)
  const deletingWorkerCount = deletingProfile ? memberWorkerCount(workers.info?.members, deletingProfile.id) : 0

  // A toast description is never empty: a failure without text falls back to a generic message
  const fail = (err: unknown) =>
    toast.error(t('teams.saveFailed', 'Could not save'), {
      description: (err instanceof Error ? err.message : String(err)).trim() || t('teams.genericError', 'Something went wrong. Try again.'),
    })
  const failed = (result: Parameters<typeof failureText>[1]) =>
    new Error(failureText(t, result, t('teams.genericError', 'Something went wrong. Try again.')))

  const makeLead = async (profileId: string) => {
    try {
      const result = await window.electronAPI.saveTeam(workspaceId, team.slug, { lead: profileId })
      if (!result?.success) throw failed(result)
      toast.success(t('teams.leadChanged', 'Team lead changed'))
    } catch (err) {
      fail(err)
    }
  }

  const deleteProfile = async (profileId: string) => {
    try {
      const result = await window.electronAPI.deleteTeamProfile(workspaceId, team.slug, profileId)
      if (!result?.success) throw failed(result)
      toast.success(t('teams.memberDeleted', 'Member deleted'))
      if (editor?.mode === 'edit' && editor.profileId === profileId) setEditor(null)
    } catch (err) {
      fail(err)
    }
  }

  const deleteTeam = async () => {
    try {
      const result = await window.electronAPI.deleteTeam(workspaceId, team.slug)
      if (!result?.success) throw failed(result)
      toast.success(t('teams.teamDeleted', 'Team deleted'))
      onBack()
    } catch (err) {
      fail(err)
    }
  }

  return (
    <>
      <div className="-mt-3">
        <Button variant="ghost" size="sm" className="-ml-2 text-secondary" onClick={onBack}>
          <ChevronLeft />
          {t('teams.allTeams', 'All teams')}
        </Button>
      </div>

      {/* Team header */}
      <SettingsCard>
        <div className="flex items-start gap-3 px-3.5 py-3">
          <TeamAvatar icon={team.icon} size="lg" />
          <div className="min-w-0 flex-1">
            <div className="text-label-lg font-semibold text-foreground break-words">{team.name}</div>
            {team.description && (
              <p className="mt-0.5 text-label-sm text-secondary break-words">{team.description}</p>
            )}
            <p className="mt-1 text-label-sm text-tertiary">
              {t('teams.profileCount', '{{count}} profiles', { count: team.profiles.length })}
            </p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => setTeamDialogOpen(true)}>
            <Pencil />
            {t('common.edit', 'Edit')}
          </Button>
        </div>
      </SettingsCard>

      {team.issues && team.issues.length > 0 && (
        <SettingsSection title={t('teams.issues', 'Issues')}>
          <SettingsCard className="px-3.5 py-3">
            <ul className="space-y-1.5">
              {teamIssueTexts(t, team).map((issue, i) => (
                <li key={i} className="flex gap-2 text-label-sm text-destructive">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  <span className="break-words">{issue}</span>
                </li>
              ))}
            </ul>
          </SettingsCard>
        </SettingsSection>
      )}

      {team.charter.trim() && (
        <SettingsSection title={t('teams.charter', 'Charter')}>
          <SettingsCard className="px-3.5 py-3">
            <p className={`${settingsUI.prose} line-clamp-6 whitespace-pre-wrap break-words`}>
              {team.charter.trim()}
            </p>
          </SettingsCard>
        </SettingsSection>
      )}

      <SettingsSection title={t('teams.leadSection', 'Team lead')}>
        <SettingsCard>
          {lead ? (
            <ProfileRow profile={lead} isLead onOpen={() => setEditor({ mode: 'edit', profileId: lead.id })} />
          ) : (
            <p className="px-3.5 py-3 text-label-sm text-tertiary">
              {t('teams.noLead', 'No lead is set. Open a member and choose "Make lead".')}
            </p>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t('teams.membersSection', 'Members')}
        description={t('teams.membersDescription', 'The lead hands tasks to members based on their role and description.')}
      >
        {members.length > 0 && (
          <SettingsCard>
            {members.map(profile => (
              <ProfileRow
                key={profile.id}
                profile={profile}
                onOpen={() => setEditor({ mode: 'edit', profileId: profile.id })}
                onMakeLead={() => setMakeLeadId(profile.id)}
                onDelete={() => setDeleteProfileId(profile.id)}
              />
            ))}
          </SettingsCard>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          <EditPopover
            align="start"
            width={teamPopoverWidth()}
            trigger={
              <Button variant="secondary">
                <Sparkles />
                {t('teams.addMemberWithAgent', 'Add member with agent')}
              </Button>
            }
            {...addMemberConfig}
          />
          <Button variant="secondary" onClick={() => setEditor({ mode: 'create' })}>
            <Plus />
            {t('teams.addMemberManually', 'Add member manually')}
          </Button>
        </div>
      </SettingsSection>

      <WorkersSection workspaceId={workspaceId} team={team} workers={workers} />

      <SettingsSection title={t('teams.dangerZone', 'Delete team')} variant="danger">
        <SettingsCard>
          <div className="flex flex-wrap items-center gap-3 px-3.5 py-3">
            <p className="min-w-0 flex-1 text-label-sm text-secondary">
              {t('teams.deleteTeamHint', 'Removes the team folder with its charter and all profiles.')}
            </p>
            <Button variant="danger" onClick={() => setDeleteTeamOpen(true)}>
              <Trash2 />
              {t('teams.deleteTeam', 'Delete team')}
            </Button>
          </div>
        </SettingsCard>
      </SettingsSection>

      {/* Dialogs */}
      <ProfileEditor
        open={editor?.mode === 'create' || !!editingProfile}
        onOpenChange={(open) => { if (!open) setEditor(null) }}
        workspaceId={workspaceId}
        teamSlug={team.slug}
        profile={editingProfile}
        isLead={!!editingProfile && editingProfile.id === team.lead}
        onMakeLead={editingProfile ? () => { const id = editingProfile.id; setEditor(null); setMakeLeadId(id) } : undefined}
        onDelete={editingProfile ? () => { const id = editingProfile.id; setEditor(null); setDeleteProfileId(id) } : undefined}
      />

      <TeamEditDialog open={teamDialogOpen} onOpenChange={setTeamDialogOpen} workspaceId={workspaceId} team={team} />

      <ConfirmDialog
        open={!!makingLead}
        onOpenChange={(open) => { if (!open) setMakeLeadId(null) }}
        title={t('teams.makeLeadTitle', 'Make {{name}} the lead?', { name: makingLead?.name ?? '' })}
        description={t('teams.makeLeadDescription', "Existing team chats receive {{name}}'s instructions and the team member list on their next message.", { name: makingLead?.name ?? '' })}
        confirmLabel={t('teams.makeLead', 'Make lead')}
        confirmVariant="primary"
        onConfirm={() => makingLead ? makeLead(makingLead.id) : undefined}
      />

      <ConfirmDialog
        open={!!deletingProfile}
        onOpenChange={(open) => { if (!open) setDeleteProfileId(null) }}
        title={t('teams.deleteMemberTitle', 'Delete {{name}}?', { name: deletingProfile?.name ?? '' })}
        description={deletingWorkerCount > 0
          ? t('teams.deleteMemberWithWorkersDescription', { count: deletingWorkerCount, defaultValue: "The profile file is removed from the team, and its {{count}} workers are archived. The profile can't be restored." })
          : t('teams.deleteMemberDescription', 'The profile file is removed from the team. This can\'t be undone.')}
        confirmLabel={t('teams.delete', 'Delete')}
        onConfirm={() => deletingProfile ? deleteProfile(deletingProfile.id) : undefined}
      />

      <ConfirmDialog
        open={deleteTeamOpen}
        onOpenChange={setDeleteTeamOpen}
        title={t('teams.deleteTeamTitle', 'Delete {{name}}?', { name: team.name })}
        description={t('teams.deleteTeamDescription', 'The team, its charter and all {{count}} profiles are removed. This can\'t be undone.', { count: team.profiles.length })}
        confirmLabel={t('teams.deleteTeam', 'Delete team')}
        onConfirm={deleteTeam}
      />
    </>
  )
}

// ─────────────────────────────────────────────────────────────────────────────

function ProfileRow({
  profile,
  isLead,
  onOpen,
  onMakeLead,
  onDelete,
}: {
  profile: TeamProfile
  isLead?: boolean
  onOpen: () => void
  onMakeLead?: () => void
  onDelete?: () => void
}) {
  const { t } = useTranslation()
  const [menuOpen, setMenuOpen] = React.useState(false)
  // Let the menu close (and return focus) before a dialog opens
  const afterMenu = (action: () => void) => () => {
    setMenuOpen(false)
    requestAnimationFrame(action)
  }

  const modelText = profile.model || profile.llmConnection || t('teams.workspaceDefault', 'Workspace default')
  const meta = [
    modelText,
    profile.thinkingLevel ? t(`thinking.${profile.thinkingLevel}`, profile.thinkingLevel) : null,
    profile.sources.length ? t('teams.sourceCount', '{{count}} sources', { count: profile.sources.length }) : null,
    profile.skills.length ? t('teams.skillCount', '{{count}} skills', { count: profile.skills.length }) : null,
  ].filter(Boolean).join(' · ')

  return (
    <div className="flex items-center gap-1 pr-2">
      <button
        type="button"
        onClick={onOpen}
        className="flex min-h-14 min-w-0 flex-1 items-start gap-3 px-3.5 py-3 text-left active:bg-fill-pressed hover:bg-fill-hover"
      >
        <TeamAvatar icon={profile.icon} kind="profile" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-label font-medium text-foreground break-words">{profile.name}</span>
            {isLead && (
              <TeamPill tone="accent">
                <Crown className="size-3" />
                {t('teams.leadBadge', 'Lead')}
              </TeamPill>
            )}
          </div>
          <p className="text-label-sm text-secondary break-words">{profile.role}</p>
          {profile.description && (
            <p className="mt-0.5 line-clamp-2 text-label-sm text-tertiary break-words">{profile.description}</p>
          )}
          <p className="mt-1 truncate text-label-sm text-tertiary">{meta}</p>
        </div>
      </button>
      <DropdownMenu modal={false} open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          <IconButton aria-label={t('teams.profileActions', 'Profile actions')} icon={<MoreHorizontal className="size-4" />} />
        </DropdownMenuTrigger>
        <StyledDropdownMenuContent align="end">
          <StyledDropdownMenuItem onClick={afterMenu(onOpen)}>
            <Pencil className="h-3.5 w-3.5" />
            <span>{t('teams.editProfile', 'Edit profile')}</span>
          </StyledDropdownMenuItem>
          {onMakeLead && (
            <StyledDropdownMenuItem onClick={afterMenu(onMakeLead)}>
              <Crown className="h-3.5 w-3.5" />
              <span>{t('teams.makeLead', 'Make lead')}</span>
            </StyledDropdownMenuItem>
          )}
          {onDelete && (
            <>
              <StyledDropdownMenuSeparator />
              <StyledDropdownMenuItem onClick={afterMenu(onDelete)} variant="destructive">
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t('teams.deleteMember', 'Delete member')}</span>
              </StyledDropdownMenuItem>
            </>
          )}
        </StyledDropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
