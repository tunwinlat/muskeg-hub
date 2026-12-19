import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { useTeams } from '@/atoms/teams'

/**
 * The workspace's teams for many small readers (session-list rows). `useTeams` shares one request
 * per workspace and one `teams:changed` subscription between all its callers, so a row mounted on
 * its own (no chat header or settings page open) still follows team changes.
 */
export function useTeamsCached(workspaceId: string | null | undefined): AgentTeam[] {
  return useTeams(workspaceId)
}
