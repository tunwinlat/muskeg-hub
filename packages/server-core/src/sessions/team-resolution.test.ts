import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setPermissionMode } from '@craft-agent/shared/agent'
import type { AgentTeam, TeamProfile } from '@craft-agent/shared/teams/types'
import { SessionManager, createManagedSession } from './SessionManager.ts'

/**
 * #24: strict team/profile resolution through the real team tools, and lead binding — a
 * user-driven team chat follows the team's current lead, a delegated member keeps its profile.
 */

const p = (id: string, name: string, role: string): TeamProfile =>
  ({ id, name, role, sources: [], skills: [], instructions: '', path: `/p/${id}.md` })

const field: AgentTeam = {
  slug: 'field-research', name: 'Field Research', description: 'Surveys', lead: 'pi', charter: '', path: '/ws/teams/field-research',
  profiles: [
    p('pi', 'Principal Investigator', 'Designs studies and plans assessments'),
    p('risk', 'Risk Assessor', 'Weighs hazards'),
    p('ecologist', 'Field Ecologist', 'Surveys'),
  ],
}
const data: AgentTeam = { slug: 'data', name: 'Data', description: 'Data', lead: 'dl', charter: '', path: '/ws/teams/data', profiles: [p('dl', 'Data Lead', 'Leads')] }
const marketing: AgentTeam = { slug: 'marketing', name: 'Marketing', description: 'Mkt', lead: 'ml', charter: '', path: '/ws/teams/marketing', profiles: [p('ml', 'Marketing Lead', 'Leads')] }

describe('team resolution and lead binding (#24)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let teams: AgentTeam[]
  let created: Array<{ name?: string }>
  let events: Array<{ type: string; sessionId?: string; changes?: Record<string, unknown> }>
  let seq = 0

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-team-resolution-'))
    sm = new SessionManager()
    teams = [field, data, marketing]
    created = []
    events = []
    const s = sm as any
    s.loadTeamsSafe = () => teams
    s.persistSession = () => {}
    s.flushSession = async () => {}
    s.existingSourceSlugs = () => []
    s.admitMessage = async () => ({ messageId: 'm', outcome: 'started' })
    s.createSession = async (_ws: string, options: { name?: string }) => {
      created.push(options)
      const id = `child-${++seq}`
      s.sessions.set(id, createManagedSession({ id, name: id }, workspace() as never, { messagesLoaded: true }))
      return { id }
    }
    sm.setEventSink((_channel: unknown, _target: unknown, e: any) => { events.push(e) })
  })

  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  const workspace = () => ({ id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() })

  function session(profileId: string | null, opts: { delegated?: boolean; kind?: 'team' | 'member'; teamSlug?: string } = {}) {
    const id = `s-${++seq}`
    const managed = createManagedSession({ id, name: id }, workspace() as never, { messagesLoaded: true })
    if (profileId) managed.team = { teamSlug: opts.teamSlug ?? 'field-research', profileId }
    if (opts.delegated) {
      managed.parentSessionId = 'parent'
      managed.delegation = { kind: opts.kind ?? 'member', title: 't', task: 't', status: 'running', startedAt: 1, updatedAt: 1 }
    }
    ;(sm as any).sessions.set(id, managed)
    setPermissionMode(id, 'allow-all')
    return managed
  }

  const turnContext = (m: unknown) => (sm as any).takeTeamContext(m) as string | null
  const fns = (m: unknown) => (sm as any).buildTeamsFns(m)

  describe('lead binding', () => {
    it('an existing user-driven team chat gets the new lead\'s context, with the roster, after a lead change', () => {
      const chat = session('pi') // bound as lead when the team's lead was "pi"
      const first = turnContext(chat)!
      expect(first).toContain('**Principal Investigator**')
      expect(first).toContain('You lead this team')
      expect(turnContext(chat)).toBeNull() // unchanged → not re-sent

      teams = [{ ...field, lead: 'ecologist' }, data, marketing] // "Make lead" on Field Ecologist
      const second = turnContext(chat)!
      expect(second).toContain('**Field Ecologist**')
      expect(second).toContain('You lead this team')
      expect(second).not.toContain('You are a member')
      expect(second).toContain('## Your team members')
      expect(second).toContain('"pi": Principal Investigator') // the former lead is on the roster now
      expect(second).not.toContain('"ecologist":') // …and the new lead is not
      expect(chat.team).toEqual({ teamSlug: 'field-research', profileId: 'ecologist' })
      expect(events.some(e => e.type === 'session_metadata_changed' && e.sessionId === chat.id && (e.changes as any).team?.profileId === 'ecologist')).toBe(true)
      expect(turnContext(chat)).toBeNull()
    })

    it('a binding persisted by an older version (stale lead id, no marker) follows the lead too', () => {
      const chat = session('risk') // not the lead at all any more
      expect(turnContext(chat)).toContain('You lead this team')
      expect(turnContext(chat)).toBeNull()
      expect(chat.team!.profileId).toBe('pi')
    })

    it('a delegated member keeps its fixed profile and gets no new context when the lead changes', () => {
      const member = session('risk', { delegated: true })
      const first = turnContext(member)!
      expect(first).toContain('**Risk Assessor**')
      expect(first).toContain('You are a member')

      teams = [{ ...field, lead: 'ecologist' }, data, marketing]
      expect(turnContext(member)).toBeNull()
      expect(member.team).toEqual({ teamSlug: 'field-research', profileId: 'risk' })
      expect(events.filter(e => e.type === 'session_metadata_changed')).toHaveLength(0)
    })

    it('a team without a usable lead sends no profile context to a user-driven chat (strict, no fallback)', () => {
      const chat = session('pi')
      teams = [{ ...field, lead: 'gone' }, data, marketing]
      expect(turnContext(chat)).toBeNull()
      expect(chat.team!.profileId).toBe('pi')
    })
  })

  describe('gaps found in independent verification (#24)', () => {
    it('a delegated lead (assign_team) keeps its fixed profile binding when the lead changes (no rewrite, no event)', () => {
      const delegatedLead = session('pi', { delegated: true, kind: 'team' })
      expect(turnContext(delegatedLead)).toContain('You lead this team')
      teams = [{ ...field, lead: 'ecologist' }, data, marketing]
      // The re-sent text still describes it as the lead it was started as (#119), not as a member
      const resent = turnContext(delegatedLead)
      expect(resent).toContain('You lead this team')
      expect(resent).not.toContain('You are a member of this team')
      expect(delegatedLead.team).toEqual({ teamSlug: 'field-research', profileId: 'pi' })
      expect(events.filter(e => e.type === 'session_metadata_changed')).toHaveLength(0)
    })

    it('a delegated member asking for a fuzzy ref never resolves to itself', async () => {
      const risk = session('risk', { delegated: true })
      // "assess" fuzzy-matches the lead's role and the caller's own name; the caller is excluded, so it
      // resolves to the lead, which a member may not delegate to (#22): refused as that, not as "own profile"
      const before = created.length
      await expect(fns(risk).delegateToMember({ member: 'assess', task: 't' })).rejects.toThrow(/leads this team/)
      expect(created).toHaveLength(before)
    })

    it('refs are trimmed and case-insensitive for teams and members', async () => {
      const chief = session(null)
      expect((await fns(chief).assignTeam({ team: '  Data  ', task: 't' })).profileName).toBe('Data Lead')
      const lead = session('pi')
      expect((await fns(lead).delegateToMember({ member: '  RISK  ', task: 't' })).profileName).toBe('Risk Assessor')
    })

    it('an empty or blank ref is not found, never "matches everything"', async () => {
      const chief = session(null)
      await expect(fns(chief).assignTeam({ team: '   ', task: 't' })).rejects.toThrow('No team matches')
      const lead = session('pi')
      await expect(fns(lead).delegateToMember({ member: '', task: 't' })).rejects.toThrow('No member of Field Research matches')
      expect(created).toHaveLength(0)
    })

    it('a team without a usable lead is refused by assign_team and handover_to_team (server side of picker agreement)', async () => {
      teams = [{ ...field, lead: 'gone' }, { ...data, lead: '' }, marketing]
      const chief = session(null)
      await expect(fns(chief).assignTeam({ team: 'field-research', task: 't' })).rejects.toThrow('has no lead profile')
      await expect(fns(chief).assignTeam({ team: 'data', task: 't' })).rejects.toThrow('has no lead profile')
      await expect(fns(chief).handoverToTeam({ team: 'field-research', task: 't', summary: 's' })).rejects.toThrow('has no lead profile')
      expect(created).toHaveLength(0)
      expect((await fns(chief).assignTeam({ team: 'marketing', task: 't' })).profileName).toBe('Marketing Lead')
    })
  })

  describe('delegate_to_member', () => {
    it('"assess" from the lead resolves to the Risk Assessor, not the lead whose role mentions assessments', async () => {
      const lead = session('pi')
      const started = await fns(lead).delegateToMember({ member: 'assess', task: 'assess the risks' })
      expect(started.profileName).toBe('Risk Assessor')
      expect(created[0]!.name).toStartWith('Risk Assessor:')
    })

    it('normal delegation by id, name and role still resolves', async () => {
      const lead = session('pi')
      expect((await fns(lead).delegateToMember({ member: 'ecologist', task: 't' })).profileName).toBe('Field Ecologist')
      expect((await fns(lead).delegateToMember({ member: 'risk assessor', task: 't' })).profileName).toBe('Risk Assessor')
      expect((await fns(lead).delegateToMember({ member: 'Surveys', task: 't' })).profileName).toBe('Field Ecologist')
    })

    it('an ambiguous ref is an error that lists the candidates and starts nothing', async () => {
      const lead = session('pi')
      const err = await fns(lead).delegateToMember({ member: 'r', task: 't' }).catch((e: Error) => e)
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toContain('matches more than one')
      expect((err as Error).message).toContain('"risk"')
      expect((err as Error).message).toContain('"ecologist"')
      expect((err as Error).message).not.toContain('"pi"') // the caller is never a candidate
      expect(created).toHaveLength(0)
    })

    it('refuses the caller\'s own profile when the ref is exact', async () => {
      const lead = session('pi')
      for (const ref of ['pi', 'Principal Investigator']) {
        await expect(fns(lead).delegateToMember({ member: ref, task: 't' })).rejects.toThrow('your own profile')
      }
      expect(created).toHaveLength(0)
    })

    it('a lead changed since the session was bound is still "self" (and its former self a valid member)', async () => {
      const chat = session('pi')
      teams = [{ ...field, lead: 'ecologist' }, data, marketing]
      await expect(fns(chat).delegateToMember({ member: 'ecologist', task: 't' })).rejects.toThrow('your own profile')
      expect((await fns(chat).delegateToMember({ member: 'pi', task: 't' })).profileName).toBe('Principal Investigator')
    })

    it('not found lists the other members', async () => {
      const lead = session('pi')
      await expect(fns(lead).delegateToMember({ member: 'zzz', task: 't' })).rejects.toThrow(/No member of Field Research matches "zzz"\. Members: "risk".*"ecologist"/)
    })
  })

  describe('assign_team / handover_to_team', () => {
    it('a partial ref that fits several teams is ambiguous, not the first team', async () => {
      const chief = session(null)
      const err = await fns(chief).assignTeam({ team: 'a', task: 't' }).catch((e: Error) => e)
      expect((err as Error).message).toContain('matches more than one team')
      for (const slug of ['field-research', 'data', 'marketing']) expect((err as Error).message).toContain(`"${slug}"`)
      expect(created).toHaveLength(0)
      await expect(fns(chief).handoverToTeam({ team: 'a', task: 't', summary: 's' })).rejects.toThrow('matches more than one team')
    })

    it('exact slug, exact name and a unique substring still assign the team\'s lead', async () => {
      const chief = session(null)
      expect((await fns(chief).assignTeam({ team: 'data', task: 't' })).profileName).toBe('Data Lead')
      expect((await fns(chief).assignTeam({ team: 'MARKETING', task: 't' })).profileName).toBe('Marketing Lead')
      expect((await fns(chief).assignTeam({ team: 'field', task: 't' })).profileName).toBe('Principal Investigator')
    })

    it('an unknown team says so', async () => {
      await expect(fns(session(null)).assignTeam({ team: 'legal', task: 't' })).rejects.toThrow('No team matches "legal"')
    })
  })
})
