/**
 * Drafts for the profile and team editors: the form state, and the update a save sends (only the
 * fields that changed against the on-open snapshot, see edit-snapshot.ts). Pure, unit-tested in
 * __tests__/edit-snapshot.test.ts.
 */
import type { AgentTeam, AgentTeamUpdate, TeamProfile, TeamProfileUpdate } from '@craft-agent/shared/teams/types'
import type { ThinkingLevel } from '@craft-agent/shared/agent/thinking-levels'

// ── Profile ──────────────────────────────────────────────────────────────────

export interface ProfileDraft {
  icon: string
  name: string
  role: string
  description: string
  llmConnection: string
  model: string
  thinkingLevel: string
  sources: string[]
  skills: string[]
  instructions: string
}

export function toProfileDraft(profile?: TeamProfile): ProfileDraft {
  return {
    icon: profile?.icon ?? '',
    name: profile?.name ?? '',
    role: profile?.role ?? '',
    description: profile?.description ?? '',
    llmConnection: profile?.llmConnection ?? '',
    model: profile?.model ?? '',
    thinkingLevel: profile?.thinkingLevel ?? '',
    sources: profile?.sources ?? [],
    skills: profile?.skills ?? [],
    instructions: profile?.instructions ?? '',
  }
}

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])

/** Changed fields only. Cleared optional strings become '' so the server removes them. */
export function diffProfileDraft(draft: ProfileDraft, original: ProfileDraft): TeamProfileUpdate {
  const update: TeamProfileUpdate = {}
  const str = (key: 'icon' | 'name' | 'role' | 'description' | 'llmConnection' | 'model' | 'instructions') => {
    const next = key === 'instructions' ? draft[key] : draft[key].trim()
    if (next !== original[key]) update[key] = next
  }
  str('icon'); str('name'); str('role'); str('description'); str('llmConnection'); str('model'); str('instructions')
  if (draft.thinkingLevel !== original.thinkingLevel) update.thinkingLevel = draft.thinkingLevel as ThinkingLevel
  if (!sameList(draft.sources, original.sources)) update.sources = draft.sources
  if (!sameList(draft.skills, original.skills)) update.skills = draft.skills
  return update
}

/** Fields of a new profile (empty optional values omitted). */
export function createProfileFields(draft: ProfileDraft): TeamProfileUpdate & { name: string; role: string } {
  const fields: TeamProfileUpdate & { name: string; role: string } = {
    name: draft.name.trim(),
    role: draft.role.trim(),
    sources: draft.sources,
    skills: draft.skills,
    instructions: draft.instructions,
  }
  if (draft.icon.trim()) fields.icon = draft.icon.trim()
  if (draft.description.trim()) fields.description = draft.description.trim()
  if (draft.llmConnection) fields.llmConnection = draft.llmConnection
  if (draft.model) fields.model = draft.model
  if (draft.thinkingLevel) fields.thinkingLevel = draft.thinkingLevel as ThinkingLevel
  return fields
}

// ── Team ─────────────────────────────────────────────────────────────────────

export interface TeamDraft {
  name: string
  description: string
  icon: string
  lead: string
  charter: string
}

export function toTeamDraft(team: AgentTeam): TeamDraft {
  return {
    name: team.name,
    description: team.description ?? '',
    icon: team.icon ?? '',
    lead: team.lead,
    charter: team.charter ?? '',
  }
}

/** Changed fields only (a cleared icon is sent as '' to remove it). */
export function diffTeamDraft(draft: TeamDraft, original: TeamDraft): AgentTeamUpdate {
  const update: AgentTeamUpdate = {}
  if (draft.name.trim() !== original.name) update.name = draft.name.trim()
  if (draft.description.trim() !== original.description) update.description = draft.description.trim()
  if (draft.icon.trim() !== original.icon) update.icon = draft.icon.trim()
  if (draft.lead !== original.lead) update.lead = draft.lead
  if (draft.charter !== original.charter) update.charter = draft.charter
  return update
}

// ── Required fields ──────────────────────────────────────────────────────────

/** A required field the editors want filled before Save is possible. */
export type RequiredProblem = 'name' | 'role'

/** Required fields of a profile that are still empty (name and role). */
export function profileProblems(draft: Pick<ProfileDraft, 'name' | 'role'>): RequiredProblem[] {
  const out: RequiredProblem[] = []
  if (!draft.name.trim()) out.push('name')
  if (!draft.role.trim()) out.push('role')
  return out
}

/** Required fields of a team that are still empty (name). */
export function teamProblems(draft: Pick<TeamDraft, 'name'>): RequiredProblem[] {
  return draft.name.trim() ? [] : ['name']
}

/**
 * The label of a saved model that is not among the connection's models: "name (missing)" only when
 * the connection lists models (so it can tell the model is gone). A connection that lists none can't
 * tell, and `validateTeam` doesn't warn then either, so the name stands alone.
 */
export function unknownModelLabel(model: string, listedModels: readonly string[], missingText: string): string {
  return listedModels.length > 0 ? `${model} (${missingText})` : model
}
