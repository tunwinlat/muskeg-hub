import { describe, expect, it } from 'bun:test'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { processEvent } from '../../processor'
import type { SessionState } from '../../types'
import { extractSessionMeta, type SessionMeta } from '@/atoms/sessions'
import { buildMappedTree } from '../../../components/projects/mapped-tree'

// #192: "Switch provider…" re-parents the project's team to the new orchestrator and the server
// announces each moved child with `session_metadata_changed { parentSessionId }`.
const TEAMS = [{ slug: 'backend', name: 'Backend', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead', role: 'lead' }] } as unknown as AgentTeam]

const child = (id: string, parent: string): SessionMeta => ({
  id, workspaceId: 'w', projectId: 'p', parentSessionId: parent, lastMessageAt: 10,
  team: { teamSlug: 'backend', profileId: 'lead' },
  delegation: { kind: 'team', status: 'running', title: 't', task: 'do it', startedAt: 1, updatedAt: 1 },
} as SessionMeta)

describe('session_metadata_changed { parentSessionId } (orchestrator replaced)', () => {
  it('moves the child to the new orchestrator and leaves the rest of the session alone', () => {
    const state: SessionState = {
      session: { id: 'lead-1', messages: [], parentSessionId: 'old-orch', delegation: child('lead-1', 'old-orch').delegation, team: child('lead-1', 'old-orch').team } as never,
      streaming: null,
    }
    const next = processEvent(state, { type: 'session_metadata_changed', sessionId: 'lead-1', changes: { parentSessionId: 'new-orch' } } as never)
    const session = next.state.session
    expect(session.parentSessionId).toBe('new-orch')
    expect(session.delegation?.kind).toBe('team')
    expect(session.team).toEqual({ teamSlug: 'backend', profileId: 'lead' })
    // The meta map entry the Mapped view reads is built from the session, so it carries the new parent
    expect(extractSessionMeta(session).parentSessionId).toBe('new-orch')
  })

  it('the Mapped tree of the new orchestrator picks the moved lead up and the old one loses it', () => {
    const oldOrch = { id: 'old-orch', workspaceId: 'w', projectId: 'p' } as SessionMeta
    const newOrch = { id: 'new-orch', workspaceId: 'w', projectId: 'p' } as SessionMeta
    const lead = child('lead-1', 'old-orch')
    const moved = processEvent(
      { session: { ...lead, messages: [] } as never, streaming: null },
      { type: 'session_metadata_changed', sessionId: 'lead-1', changes: { parentSessionId: 'new-orch' } } as never,
    ).state.session
    const sessions = [oldOrch, newOrch, extractSessionMeta(moved)]

    const before = buildMappedTree({ orchestrator: newOrch, sessions: [oldOrch, newOrch, lead], teams: TEAMS })
    expect(before.teams).toHaveLength(0)

    const underNew = buildMappedTree({ orchestrator: newOrch, sessions, teams: TEAMS })
    expect(underNew.teams.map(t => t.latestSessionId)).toEqual(['lead-1'])
    const underOld = buildMappedTree({ orchestrator: oldOrch, sessions, teams: TEAMS })
    expect(underOld.teams).toHaveLength(0)
  })
})
