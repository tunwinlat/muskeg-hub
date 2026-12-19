/**
 * TeamPicker — the chat header's team control.
 *
 * "No team" makes the session the chief (it can assign work to teams); a team binds the session to the
 * team's lead (the server applies the lead's connection, model, thinking level and sources). The team
 * can be chosen only before the first message; afterwards the menu shows the binding read-only with
 * the reason. Desktop: a dropdown; compact shell: an icon button opening a bottom drawer.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useSetAtom } from 'jotai'
import { AlertTriangle, Check, Crown, Lock, Users } from 'lucide-react'
import { toast } from 'sonner'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { DropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent, StyledDropdownMenuItem, StyledDropdownMenuSeparator } from '@/components/ui/styled-dropdown'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { updateSessionMetaAtom, type SessionMeta } from '@/atoms/sessions'
import { useTeams } from '@/atoms/teams'
import { cn } from '@/lib/utils'
import { teamIssueTexts } from '../team-messages'
import { canChangeTeam, canSelectTeam, resolveTeamBinding, shouldShowTeamPicker, teamLead } from './team-chat-helpers'

export interface TeamPickerProps {
  sessionId: string
  item: SessionMeta
  compact?: boolean
}

interface PickerOption {
  /** null = no team */
  slug: string | null
  icon: React.ReactNode
  title: string
  subtitle?: string
  warning?: string
  /** Can't be chosen (a team without a usable lead); shown with the reason in `warning` */
  unavailable?: boolean
}

function TeamIcon({ icon, className }: { icon?: string; className?: string }) {
  return icon
    ? <span aria-hidden="true" className={cn('inline-flex shrink-0 items-center justify-center leading-none', className)}>{icon}</span>
    : <Users aria-hidden="true" className={cn('size-4 shrink-0', className)} />
}

export function TeamPicker({ sessionId, item, compact }: TeamPickerProps) {
  const { t } = useTranslation()
  const teams = useTeams(item.workspaceId)
  const updateMeta = useSetAtom(updateSessionMetaAtom)
  const [pending, setPending] = React.useState(false)
  const [drawerOpen, setDrawerOpen] = React.useState(false)

  const binding = item.team
  const resolved = resolveTeamBinding(teams, binding)
  const editable = canChangeTeam(item) && !pending
  const currentSlug = binding?.teamSlug ?? null

  React.useEffect(() => { setDrawerOpen(false) }, [sessionId, compact])

  const choose = React.useCallback(async (slug: string | null) => {
    setDrawerOpen(false)
    if (slug === currentSlug) return
    setPending(true)
    try {
      const updated = await window.electronAPI.sessionCommand(sessionId, { type: 'setTeam', teamSlug: slug })
      // The server pushes metadata too; applying the answer now keeps the header from flickering back.
      // The team's lead settings (or the restored ones, when the team is cleared) come back with it
      if (updated && typeof updated === 'object') {
        updateMeta(sessionId, {
          team: updated.team ?? undefined,
          llmConnection: updated.llmConnection ?? undefined,
          model: updated.model ?? undefined,
          enabledSourceSlugs: updated.enabledSourceSlugs ?? undefined,
        })
      }
    } catch (error) {
      toast.error(t('teams.picker.setFailed', 'Could not change the team'), {
        description: error instanceof Error ? error.message : undefined,
      })
    } finally {
      setPending(false)
    }
  }, [currentSlug, sessionId, t, updateMeta])

  const options = React.useMemo((): PickerOption[] => {
    const list: PickerOption[] = [{
      slug: null,
      icon: <Crown aria-hidden="true" className="size-4 shrink-0 text-secondary" />,
      title: t('teams.picker.noTeam', 'No team'),
      subtitle: t('teams.picker.noTeamHint', 'Chief: can assign work to teams'),
    }]
    for (const team of teams) list.push(teamOption(team, currentSlug, t))
    // A bound team that is gone (deleted, renamed) still shows, so the binding is visible
    if (binding && !teams.some(team => team.slug === binding.teamSlug)) {
      list.push({
        slug: binding.teamSlug,
        icon: <TeamIcon />,
        title: binding.teamSlug,
        warning: t('teams.picker.missingTeam', 'This team no longer exists'),
      })
    }
    return list
  }, [teams, binding, currentSlug, t])

  if (!shouldShowTeamPicker(teams.length, binding)) return null

  const teamName = resolved?.team?.name ?? binding?.teamSlug
  const label = binding
    ? t('teams.picker.boundLabel', 'Team: {{name}}', { name: teamName })
    : t('teams.picker.noTeamLabel', 'Team: none (chief)')
  const lockedNote = t('teams.picker.locked', 'The team is fixed once the conversation starts')
  const tooltip = editable ? label : `${label} — ${lockedNote}`
  const triggerIcon = binding
    ? <TeamIcon icon={resolved?.team?.icon} className="text-label" />
    : <Users aria-hidden="true" className="size-4" />

  if (compact) {
    return (
      <>
        <PanelHeaderCenterButton
          icon={triggerIcon}
          aria-label={tooltip}
          aria-haspopup="dialog"
          aria-expanded={drawerOpen}
          disabled={pending}
          onClick={() => setDrawerOpen(true)}
        />
        <Drawer open={drawerOpen} onOpenChange={setDrawerOpen}>
          <DrawerContent>
            <DrawerHeader className="!flex flex-row items-center gap-2 pr-3">
              <DrawerTitle className="flex-1 min-w-0 truncate">{t('teams.picker.title', 'Team')}</DrawerTitle>
            </DrawerHeader>
            <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-6">
              {!editable && <LockedNote text={lockedNote} />}
              {options.map(option => {
                const selected = option.slug === currentSlug
                return (
                  <button
                    key={option.slug ?? '__none'}
                    type="button"
                    disabled={(!editable && !selected) || option.unavailable}
                    aria-pressed={selected}
                    onClick={editable ? () => void choose(option.slug) : () => setDrawerOpen(false)}
                    className={cn(
                      'flex w-full min-h-row-touch items-center gap-3 rounded-md px-2 py-2 text-left -outline-offset-2',
                      'hover:bg-fill-hover active:bg-fill-pressed disabled:pointer-events-none disabled:opacity-50',
                    )}
                  >
                    <OptionBody option={option} />
                    {selected && <Check aria-hidden="true" className="size-4 shrink-0 text-accent" />}
                  </button>
                )
              })}
            </div>
          </DrawerContent>
        </Drawer>
      </>
    )
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={tooltip}
          title={tooltip}
          disabled={pending}
          className={cn(
            'panel-header-btn titlebar-no-drag inline-flex h-control max-w-[180px] shrink-0 items-center gap-1.5 rounded-md px-1.5',
            'text-label-sm text-secondary hover:bg-fill-hover hover:text-foreground active:bg-fill-pressed',
            'data-[state=open]:bg-fill-hover data-[state=open]:text-foreground disabled:opacity-60',
            'transition-[background-color,color] duration-micro ease-out-subtle hover:duration-instant',
          )}
        >
          {triggerIcon}
          {binding
            ? <span className="truncate">{teamName}</span>
            : editable && <span className="truncate">{t('teams.picker.noTeam', 'No team')}</span>}
          {!editable && binding && <Lock aria-hidden="true" className="size-3 shrink-0 text-tertiary" />}
        </button>
      </DropdownMenuTrigger>
      <StyledDropdownMenuContent align="end" sideOffset={8} className="w-72 max-w-[calc(100vw-2rem)]">
        {!editable && (
          <>
            <LockedNote text={lockedNote} />
            <StyledDropdownMenuSeparator />
          </>
        )}
        {options.map(option => {
          const selected = option.slug === currentSlug
          return (
            <StyledDropdownMenuItem
              key={option.slug ?? '__none'}
              disabled={(!editable && !selected) || option.unavailable}
              onSelect={editable ? () => void choose(option.slug) : undefined}
              className="py-1.5"
            >
              <OptionBody option={option} />
              {selected && <Check aria-hidden="true" className="size-4 shrink-0 text-accent" />}
            </StyledDropdownMenuItem>
          )
        })}
      </StyledDropdownMenuContent>
    </DropdownMenu>
  )
}

function teamOption(team: AgentTeam, currentSlug: string | null, t: (key: string, fallback: string, options?: Record<string, unknown>) => string): PickerOption {
  const lead = teamLead(team)
  // No fallback to another profile: the server only binds a team to its configured lead (#24)
  const unavailable = !canSelectTeam(team, currentSlug)
  return {
    slug: team.slug,
    icon: <TeamIcon icon={team.icon} />,
    title: team.name,
    subtitle: lead
      ? t('teams.picker.leadSubtitle', 'Lead: {{name}} — {{role}}', { name: lead.name, role: lead.role })
      : t('teams.noLeadShort', 'No lead'),
    warning: !lead
      ? (unavailable
        ? t('teams.picker.noLeadUnavailable', 'No lead profile: set a lead in Settings → Agent Teams to use this team')
        : t('teams.picker.noLead', 'This team has no lead profile'))
      : team.issues && team.issues.length > 0 ? teamIssueTexts((key, options) => t(key, String(options?.defaultValue ?? ''), options), team)[0] : undefined,
    unavailable,
  }
}

function OptionBody({ option }: { option: PickerOption }) {
  return (
    <>
      <span className="flex size-5 shrink-0 items-center justify-center">{option.icon}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate">{option.title}</span>
        {option.subtitle && <span className="truncate text-label-sm text-tertiary">{option.subtitle}</span>}
        {option.warning && (
          <span className="flex items-center gap-1 text-label-sm text-warning">
            <AlertTriangle aria-hidden="true" className="size-3 shrink-0" />
            <span className="truncate">{option.warning}</span>
          </span>
        )}
      </span>
    </>
  )
}

function LockedNote({ text }: { text: string }) {
  return (
    <div className="flex items-start gap-2 px-2 py-1.5 text-label-sm text-tertiary">
      <Lock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{text}</span>
    </div>
  )
}
