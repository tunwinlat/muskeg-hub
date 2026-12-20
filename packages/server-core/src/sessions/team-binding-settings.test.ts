import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentTeam, TeamProfile } from '@craft-agent/shared/teams/types'
import { SessionManager, createManagedSession, type ManagedSession } from './SessionManager.ts'

/**
 * #39: picking a team applies its lead's connection, model, thinking level and sources to a session
 * that hasn't started. Clearing or switching the team puts the session's own settings back, so later
 * turns never run with settings the user didn't pick.
 */

const profile = (id: string, extra: Partial<TeamProfile> = {}): TeamProfile =>
  ({ id, name: id, role: 'r', sources: [], skills: [], instructions: '', path: `/p/${id}.md`, ...extra })
const team = (slug: string, lead: TeamProfile): AgentTeam =>
  ({ slug, name: slug, description: '', lead: lead.id, charter: '', path: `/t/${slug}`, profiles: [lead] })

const leadA = profile('lead-a', { llmConnection: 'conn-a', model: 'model-a', thinkingLevel: 'high', sources: ['src-a'] })
const leadB = profile('lead-b', { llmConnection: 'conn-b', model: 'model-b', thinkingLevel: 'low', sources: ['src-b'] })
const leadC = profile('lead-c') // sets nothing

describe('team binding restores the session settings (#39)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let teams: AgentTeam[]
  let events: Array<{ type: string; sessionId?: string; changes?: Record<string, unknown> }>
  let managed: ManagedSession

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-team-binding-'))
    sm = new SessionManager()
    teams = [team('team-a', leadA), team('team-b', leadB), team('team-c', leadC)]
    events = []
    const s = sm as any
    s.loadTeamsSafe = () => teams
    s.persistSession = () => {}
    s.flushSession = async () => {}
    s.ensureMessagesLoaded = async () => {}
    s.existingSourceSlugs = (_root: string, slugs?: string[]) => slugs ?? []
    s.llmConnectionExists = (slug: string) => slug.startsWith('conn-')
    // The real setters need config files and agents; these keep the session state the same way
    s.setSessionConnection = async (_id: string, slug: string) => { managed.llmConnection = slug }
    s.updateSessionModel = async (_id: string, _ws: string, model: string | null) => { managed.model = model ?? undefined }
    s.setSessionThinkingLevel = (_id: string, level: never) => { managed.thinkingLevel = level }
    s.setSessionSources = async (_id: string, slugs: string[]) => { managed.enabledSourceSlugs = slugs }
    s.applyProfileSettings = async (m: ManagedSession, p: TeamProfile) => {
      if (p.llmConnection) m.llmConnection = p.llmConnection
      if (p.model) m.model = p.model
      if (p.thinkingLevel) m.thinkingLevel = p.thinkingLevel
      if (p.sources.length > 0) m.enabledSourceSlugs = p.sources
    }
    sm.setEventSink((_channel: unknown, _target: unknown, e: any) => { events.push(e) })

    managed = createManagedSession({ id: 'chat', name: 'chat' }, { id: 'ws-test', name: 'Test', rootPath: tmpRoot, createdAt: 1 } as never, { messagesLoaded: true })
    managed.llmConnection = 'conn-mine'
    managed.model = 'my-model'
    managed.thinkingLevel = 'medium'
    managed.enabledSourceSlugs = ['mine']
    s.sessions.set('chat', managed)
  })

  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  it('refreshes member worker guidance when settings, mode or membership change', () => {
    const member = profile('member')
    const current = team('team-a', leadA)
    current.profiles.push(member)
    current.workers = { enabled: true } as AgentTeam['workers']
    teams = [current]
    managed.team = { teamSlug: current.slug, profileId: member.id }
    managed.delegation = { kind: 'member' } as ManagedSession['delegation']
    let tierEligible = true
    const runtime = (sm as any).workers
    runtime.tierCheck = () => ({ ok: tierEligible })
    runtime.host.getPermissionMode = () => managed.permissionMode
    managed.permissionMode = 'allow-all'
    const context = () => (sm as any).takeTeamContext(managed) as string | null
    expect(context()).toMatch(/If you choose to use a lower-tier helper[\s\S]*delegate_to_worker/)
    expect(context()).toBeNull()
    tierEligible = false
    expect(context()).toContain('current model is not eligible')
    tierEligible = true
    expect(context()).toMatch(/If you choose to use a lower-tier helper[\s\S]*delegate_to_worker/)
    managed.permissionMode = 'safe'
    expect(context()).toContain('blocks worker creation and delegation')
    current.workers = undefined
    expect(context()).toContain('Worker tools are currently unavailable')
    current.profiles = [leadA]
    expect(context()).toContain('Team or profile is no longer available')
  })

  const mine: Record<string, unknown> = { llmConnection: 'conn-mine', model: 'my-model', thinkingLevel: 'medium', enabledSourceSlugs: ['mine'] }
  const settings = (): Record<string, unknown> => ({
    llmConnection: managed.llmConnection, model: managed.model, thinkingLevel: managed.thinkingLevel, enabledSourceSlugs: managed.enabledSourceSlugs,
  })

  it('applies the lead\'s settings, remembering the session\'s own', async () => {
    await sm.setSessionTeam('chat', 'team-a')
    expect(settings()).toEqual({ llmConnection: 'conn-a', model: 'model-a', thinkingLevel: 'high', enabledSourceSlugs: ['src-a'] })
    expect(managed.preTeamSettings as unknown).toEqual(mine)
  })

  it('clearing the team restores connection, model, thinking level and sources', async () => {
    await sm.setSessionTeam('chat', 'team-a')
    await sm.setSessionTeam('chat', null)
    expect(settings()).toEqual(mine)
    expect(managed.team).toBeUndefined()
    expect(managed.preTeamSettings).toBeUndefined()
    // The renderer is told the restored values, not just that the team went
    const last = events.filter(e => e.type === 'session_metadata_changed').at(-1)!
    expect(last.changes).toMatchObject({ team: null, ...mine })
  })

  it('switching teams starts from the session\'s own settings: team A\'s sources do not stay under team B', async () => {
    await sm.setSessionTeam('chat', 'team-a')
    await sm.setSessionTeam('chat', 'team-b')
    expect(settings()).toEqual({ llmConnection: 'conn-b', model: 'model-b', thinkingLevel: 'low', enabledSourceSlugs: ['src-b'] })
    expect(managed.preTeamSettings as unknown).toEqual(mine)
  })

  it('switching to a team whose lead sets nothing leaves the session\'s own settings, not team A\'s', async () => {
    await sm.setSessionTeam('chat', 'team-a')
    await sm.setSessionTeam('chat', 'team-c')
    expect(settings()).toEqual(mine)
    expect(managed.team).toEqual({ teamSlug: 'team-c', profileId: 'lead-c' })
  })

  it('A → B → clear still ends at the original settings', async () => {
    await sm.setSessionTeam('chat', 'team-a')
    await sm.setSessionTeam('chat', 'team-b')
    await sm.setSessionTeam('chat', null)
    expect(settings()).toEqual(mine)
  })

  it('clearing a session that never had a team changes nothing', async () => {
    await sm.setSessionTeam('chat', null)
    expect(settings()).toEqual(mine)
  })

  it('restores a session that had no connection, model or sources of its own', async () => {
    managed.llmConnection = undefined
    managed.model = undefined
    managed.enabledSourceSlugs = undefined
    await sm.setSessionTeam('chat', 'team-a')
    await sm.setSessionTeam('chat', null)
    expect(managed.llmConnection).toBeUndefined()
    expect(managed.model).toBeUndefined()
    expect(managed.enabledSourceSlugs).toBeUndefined()
  })

  it('does not bring back a source that no longer exists', async () => {
    await sm.setSessionTeam('chat', 'team-a')
    ;(sm as any).existingSourceSlugs = () => []
    await sm.setSessionTeam('chat', null)
    expect(managed.enabledSourceSlugs).toEqual([])
  })

  it('refuses once the conversation has started, and changes nothing', async () => {
    await sm.setSessionTeam('chat', 'team-a')
    managed.messages.push({ id: 'm1', role: 'user', content: 'hi', timestamp: 1 } as never)
    await expect(sm.setSessionTeam('chat', null)).rejects.toThrow(/fixed once the conversation starts/)
    expect(managed.team).toBeDefined()
    expect(settings().model).toBe('model-a')
  })
})

describe('team context after an SDK-session reset (#39)', () => {
  it('re-sends the team context after a compaction event', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'sm-team-compact-'))
    try {
      const sm = new SessionManager()
      const s = sm as any
      s.persistSession = () => {}
      s.loadTeamsSafe = () => [team('team-a', leadA)]
      const m = createManagedSession({ id: 'chat', name: 'chat' }, { id: 'ws-test', name: 'Test', rootPath: tmpRoot, createdAt: 1 } as never, { messagesLoaded: true })
      s.sessions.set('chat', m)
      expect(typeof s.takeTeamContext(m)).toBe('string')
      expect(s.takeTeamContext(m)).toBeNull()
      await s.processEvent(m, { type: 'info', message: 'Compacted Conversation', compactionTrigger: 'auto' })
      expect(typeof s.takeTeamContext(m)).toBe('string')
      expect(s.takeTeamContext(m)).toBeNull()
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('is re-sent: the fingerprint is cleared when the SDK session id is cleared', () => {
    // The fingerprint says "already sent"; a reset session has lost it, so it must be sent again
    const tmpRoot = mkdtempSync(join(tmpdir(), 'sm-team-fp-'))
    try {
      const sm = new SessionManager()
      const s = sm as any
      s.persistSession = () => {}
      s.loadTeamsSafe = () => [team('team-a', leadA)]
      const m = createManagedSession({ id: 'chat', name: 'chat' }, { id: 'ws-test', name: 'Test', rootPath: tmpRoot, createdAt: 1 } as never, { messagesLoaded: true })
      s.sessions.set('chat', m)
      expect(typeof s.takeTeamContext(m)).toBe('string')
      expect(s.takeTeamContext(m)).toBeNull() // unchanged: not sent again
      // What onSdkSessionIdCleared does
      m.teamContextFingerprint = undefined
      expect(typeof s.takeTeamContext(m)).toBe('string')
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})

describe('team binding with the real setters (#39)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let managed: ManagedSession
  let events: Array<Record<string, any>>
  let connectionCalls: string[]

  // Only what needs the app's connection config or an agent is faked: the connection setter. Model,
  // thinking level and sources go through the real setters (and their events).
  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-team-binding-real-'))
    sm = new SessionManager()
    events = []
    connectionCalls = []
    const s = sm as any
    s.loadTeamsSafe = () => [team('team-r', profile('lead-r', { model: 'model-r', thinkingLevel: 'high', sources: ['src-r'] }))]
    s.persistSession = () => {}
    s.flushSession = async () => {}
    s.ensureMessagesLoaded = async () => {}
    s.existingSourceSlugs = (_root: string, slugs?: string[]) => slugs ?? []
    s.llmConnectionExists = (slug: string) => slug.startsWith('conn-') && slug !== 'conn-gone'
    s.setSessionConnection = async (_id: string, slug: string) => {
      connectionCalls.push(slug)
      managed.llmConnection = slug
      s.sendEvent({ type: 'connection_changed', sessionId: 'chat', connectionSlug: slug }, 'ws-test')
    }
    sm.setEventSink((_channel: unknown, _target: unknown, e: any) => { events.push(e) })
    managed = createManagedSession({ id: 'chat', name: 'chat' }, { id: 'ws-test', name: 'Test', rootPath: tmpRoot, createdAt: 1 } as never, { messagesLoaded: true })
    managed.model = 'my-model'
    managed.thinkingLevel = 'medium'
    managed.enabledSourceSlugs = ['mine']
    s.sessions.set('chat', managed)
  })

  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  it('bind, the user changes the model, unbind: the model the session had before the team wins', async () => {
    await sm.setSessionTeam('chat', 'team-r')
    expect(managed.model).toBe('model-r')
    expect(managed.enabledSourceSlugs).toEqual(['src-r'])
    expect(managed.thinkingLevel).toBe('high')

    await sm.updateSessionModel('chat', 'ws-test', 'picked-by-user')
    expect(managed.model).toBe('picked-by-user')

    await sm.setSessionTeam('chat', null)
    expect(managed.model).toBe('my-model')
    expect(managed.thinkingLevel).toBe('medium')
    expect(managed.enabledSourceSlugs).toEqual(['mine'])
    expect(managed.team).toBeUndefined()
    // Clients were told through the usual events, not only the metadata one
    expect(events.filter(e => e.type === 'session_model_changed').at(-1)).toMatchObject({ model: 'my-model' })
    expect(events.filter(e => e.type === 'sources_changed').length).toBeGreaterThanOrEqual(2)
  })

  it('a cleared field reaches clients as null: JSON drops undefined, and the client merges what it gets', async () => {
    managed.model = undefined
    managed.enabledSourceSlugs = undefined
    managed.thinkingLevel = undefined
    await sm.setSessionTeam('chat', 'team-r')
    await sm.setSessionTeam('chat', null)
    const changes = JSON.parse(JSON.stringify(events.filter(e => e.type === 'session_metadata_changed').at(-1)!.changes))
    expect(changes).toMatchObject({ team: null, model: null, thinkingLevel: null, enabledSourceSlugs: null })
    expect(events.filter(e => e.type === 'session_model_changed').at(-1)).toMatchObject({ model: null })
  })

  it('a saved connection that was deleted since falls back to the workspace default, with its usual event, and drops the model that belonged to the old one', async () => {
    writeFileSync(join(tmpRoot, 'config.json'), JSON.stringify({ defaults: { defaultLlmConnection: 'conn-default' } }))
    managed.llmConnection = 'conn-gone'
    ;(sm as any).applyProfileSettings = async (m: ManagedSession) => { m.llmConnection = 'conn-lead'; m.model = 'lead-model' }
    await sm.setSessionTeam('chat', 'team-r')
    expect(managed.llmConnection).toBe('conn-lead')

    await sm.setSessionTeam('chat', null)
    expect(connectionCalls).toEqual(['conn-default'])
    expect(managed.llmConnection).toBe('conn-default')
    expect(managed.model).toBeUndefined()
    expect(events.some(e => e.type === 'connection_changed' && e.connectionSlug === 'conn-default')).toBe(true)
  })

  it('a session that never had a connection goes back to the workspace default, not to the lead\'s connection', async () => {
    writeFileSync(join(tmpRoot, 'config.json'), JSON.stringify({ defaults: { defaultLlmConnection: 'conn-default' } }))
    managed.llmConnection = undefined
    ;(sm as any).applyProfileSettings = async (m: ManagedSession) => { m.llmConnection = 'conn-lead' }
    await sm.setSessionTeam('chat', 'team-r')
    await sm.setSessionTeam('chat', null)
    expect(managed.llmConnection as unknown).toBe('conn-default')
    expect(connectionCalls).toEqual(['conn-default'])
  })

  it('with no saved connection and no default, the lead\'s connection is cleared and the client is told so', async () => {
    managed.llmConnection = undefined
    ;(sm as any).applyProfileSettings = async (m: ManagedSession) => { m.llmConnection = 'conn-lead' }
    await sm.setSessionTeam('chat', 'team-r')
    await sm.setSessionTeam('chat', null)
    expect(managed.llmConnection).toBeUndefined()
    const changes = JSON.parse(JSON.stringify(events.filter(e => e.type === 'session_metadata_changed').at(-1)!.changes))
    expect(changes.llmConnection).toBeNull()
  })
})
