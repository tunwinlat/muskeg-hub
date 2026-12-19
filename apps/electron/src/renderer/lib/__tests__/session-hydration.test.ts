import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import type { Session } from '../../../shared/types'
import { loadedSessionsAtom, sessionAtomFamily, sessionMetaMapAtom } from '../../atoms/sessions'
import { applyCreatedSessionMetadata } from '../background-session-refresh'
import {
  HYDRATION_MAX_HELD_EVENTS,
  createSessionStoreEventGate,
  isReplayableWhenUnknown,
} from '../session-hydration'

interface FakeSession {
  id: string
  name?: string
  parentSessionId?: string
  team?: string
  delegation?: string
  isProcessing?: boolean
  errors?: number
}
type FakeEvent = { type: string; sessionId: string; changes?: Partial<FakeSession> }

const memberOnServer: FakeSession = {
  id: 'member-1',
  name: 'Security review',
  parentSessionId: 'lead-1',
  team: 'software',
  delegation: 'member',
}

const tick = () => new Promise((r) => setTimeout(r, 0))

/**
 * A stand-in for the renderer store and the App.tsx event handler. Like the real event processor,
 * `handle` builds a blank row (no name, no parent) for an id it does not have, which is the bug the
 * gate must keep from happening.
 */
function setup(
  fetchSession: (id: string) => Promise<FakeSession | null>,
  timing: { fetchTimeoutMs?: number; failureCooldownMs?: number } = {},
) {
  const rows = new Map<string, FakeSession>()
  const calls = {
    fetches: [] as string[],
    replaced: [] as string[],
    added: [] as string[],
    synced: [] as string[],
    permissionRefreshes: 0,
    listRefreshes: [] as string[],
    errors: [] as string[],
    processed: [] as string[],
  }
  const blankRowsSeen: string[] = []
  let clock = 1_000
  let privateLocked = (_error: unknown) => false

  const handle = (event: FakeEvent) => {
    calls.processed.push(event.type)
    if (event.type === 'session_deleted') { rows.delete(event.sessionId); return }
    let row = rows.get(event.sessionId)
    if (!row) {
      row = { id: event.sessionId } // createEmptySession(): unnamed, top-level
      blankRowsSeen.push(event.sessionId)
    }
    if (event.type === 'error') row = { ...row, errors: (row.errors ?? 0) + 1, isProcessing: false }
    else if (event.type === 'complete') row = { ...row, isProcessing: false }
    rows.set(event.sessionId, { ...row, ...event.changes })
  }

  const gate = createSessionStoreEventGate<FakeSession, FakeEvent>({
    fetchMetadata: (id) => { calls.fetches.push(id); return fetchSession(id) },
    isKnown: (id) => rows.has(id),
    applyMetadata: (s) => { (rows.has(s.id) ? calls.replaced : calls.added).push(s.id); rows.set(s.id, { ...s }) },
    syncSessionOptions: (s) => { calls.synced.push(s.id) },
    refreshPendingPermissions: () => { calls.permissionRefreshes++ },
    refreshSessionList: (reason) => { calls.listRefreshes.push(reason) },
    isPrivateLockedError: (e) => privateLocked(e),
    logError: (message) => { calls.errors.push(message) },
    processEvent: handle,
  }, { ...timing, now: () => clock })

  /** What App.tsx does with every session event */
  const deliver = (event: FakeEvent) => {
    if (gate.route(event) === 'handled') return
    handle(event)
  }
  return {
    rows, calls, gate, deliver, blankRowsSeen,
    advance: (ms: number) => { clock += ms },
    setPrivateLocked: (fn: (error: unknown) => boolean) => { privateLocked = fn },
  }
}

describe('session event gate (#54)', () => {
  it('metadata arriving before the session_created fetch resolves never builds a blank row', async () => {
    let resolveFetch!: (s: FakeSession) => void
    const ctx = setup(() => new Promise((r) => { resolveFetch = r }))

    ctx.deliver({ type: 'session_created', sessionId: 'member-1' })
    ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: 'software', delegation: 'member' } })

    expect(ctx.rows.size).toBe(0)
    expect(ctx.calls.fetches).toEqual(['member-1']) // one shared fetch

    resolveFetch(memberOnServer)
    await tick()

    expect(ctx.rows.get('member-1')).toEqual(memberOnServer)
    expect(ctx.blankRowsSeen).toEqual([])
    expect(ctx.calls.added).toEqual(['member-1'])
    expect(ctx.calls.synced).toEqual(['member-1'])
  })

  it('metadata with no session_created in flight fetches the session instead of building a placeholder', async () => {
    const ctx = setup(async () => memberOnServer)
    ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: 'software', delegation: 'member' } })
    expect(ctx.rows.size).toBe(0)
    await tick()
    expect(ctx.calls.fetches).toEqual(['member-1'])
    expect(ctx.rows.get('member-1')).toMatchObject({ name: 'Security review', parentSessionId: 'lead-1', team: 'software' })
    expect(ctx.blankRowsSeen).toEqual([])
  })

  it('a rejected fetch refreshes the list, builds no blank row and does not replay held events', async () => {
    const ctx = setup(async () => { throw new Error('socket closed') })
    ctx.deliver({ type: 'session_created', sessionId: 'member-1' })
    ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: 'software', delegation: 'member' } })
    await tick()

    expect(ctx.rows.size).toBe(0)
    expect(ctx.blankRowsSeen).toEqual([])
    expect(ctx.calls.processed).toEqual([]) // nothing replayed after the failure
    expect(ctx.calls.listRefreshes).toEqual(['session-created-recovery'])
    expect(ctx.calls.errors).toHaveLength(1)
    expect(ctx.gate.isHydrating('member-1')).toBe(false)

    // The refresh puts the real row in the list; later events then apply to it
    ctx.rows.set('member-1', { ...memberOnServer })
    ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'Renamed' } })
    expect(ctx.rows.get('member-1')).toMatchObject({ name: 'Renamed', parentSessionId: 'lead-1', team: 'software' })
  })

  it('a private-locked rejection refreshes the list as a private session, without logging an error', async () => {
    const ctx = setup(async () => { throw Object.assign(new Error('locked'), { code: 'PRIVATE_LOCKED' }) })
    ctx.setPrivateLocked((e) => (e as { code?: string }).code === 'PRIVATE_LOCKED')
    ctx.deliver({ type: 'session_created', sessionId: 'private-1' })
    await tick()
    expect(ctx.calls.listRefreshes).toEqual(['private-session-created'])
    expect(ctx.calls.errors).toEqual([])
    expect(ctx.rows.size).toBe(0)
  })

  it('an empty fetch (session gone) refreshes the list and builds no row', async () => {
    const ctx = setup(async () => null)
    ctx.deliver({ type: 'complete', sessionId: 'gone-1' })
    await tick()
    expect(ctx.rows.size).toBe(0)
    expect(ctx.calls.listRefreshes).toEqual(['session-created-recovery'])
    expect(ctx.calls.errors).toEqual([]) // not an error: the server just has no such session
  })

  it('replaces a metadata-only row and adds an unknown one', async () => {
    const ctx = setup(async () => memberOnServer)
    ctx.rows.set('other', { id: 'other' })
    ctx.deliver({ type: 'session_created', sessionId: 'member-1' })
    await tick()
    expect(ctx.calls.added).toEqual(['member-1'])

    ctx.deliver({ type: 'session_created', sessionId: 'member-1' }) // row exists now: replace
    await tick()
    expect(ctx.calls.replaced).toEqual(['member-1'])
  })

  it('dedupes concurrent events for one id into one fetch and replays state events in order', async () => {
    let resolveFetch!: (s: FakeSession) => void
    const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
    ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'First' } })
    ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'Second' } })
    ctx.deliver({ type: 'text_delta', sessionId: 'member-1' }) // dropped: the fetched copy is current
    expect(ctx.calls.fetches).toEqual(['member-1'])

    resolveFetch({ ...memberOnServer, name: 'Stale' })
    await tick()
    expect(ctx.rows.get('member-1')!.name).toBe('Second')
    expect(ctx.calls.processed).toEqual(['name_changed', 'name_changed'])
  })

  it('does not hold streaming events, and passes through task_activity / project_id_changed for unknown ids', async () => {
    const ctx = setup(async () => memberOnServer)
    ctx.deliver({ type: 'text_delta', sessionId: 'member-1' })
    await tick()
    expect(ctx.calls.processed).toEqual([])

    expect(ctx.gate.route({ type: 'task_activity', sessionId: 'x' })).toBe('process')
    expect(ctx.gate.route({ type: 'project_id_changed', sessionId: 'x' })).toBe('process')
    expect(ctx.gate.route({ type: 'session_metadata_changed', sessionId: 'unknown' })).toBe('handled')
  })

  it('processes events for a known session directly, without a fetch', () => {
    const ctx = setup(async () => memberOnServer)
    ctx.rows.set('member-1', { ...memberOnServer })
    ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'New' } })
    expect(ctx.calls.fetches).toEqual([])
    expect(ctx.rows.get('member-1')!.name).toBe('New')
  })

  describe('prompts and turn ends while the session is being fetched', () => {
    it('replays permission, credential and auth requests after the load, and re-pulls pending permissions', async () => {
      let resolveFetch!: (s: FakeSession) => void
      const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
      ctx.deliver({ type: 'session_created', sessionId: 'member-1' })
      ctx.deliver({ type: 'permission_request', sessionId: 'member-1' })
      ctx.deliver({ type: 'credential_request', sessionId: 'member-1' })
      ctx.deliver({ type: 'auth_request', sessionId: 'member-1' })
      expect(ctx.calls.processed).toEqual([])

      resolveFetch({ ...memberOnServer, isProcessing: true })
      await tick()
      expect(ctx.calls.processed).toEqual(['permission_request', 'credential_request', 'auth_request'])
      expect(ctx.calls.permissionRefreshes).toBe(1)
    })

    it('a mid-turn member: a held complete is replayed when the fetched copy is still processing', async () => {
      let resolveFetch!: (s: FakeSession) => void
      const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
      ctx.deliver({ type: 'complete', sessionId: 'member-1' })
      resolveFetch({ ...memberOnServer, isProcessing: true }) // fetched before the turn ended
      await tick()
      expect(ctx.calls.processed).toEqual(['complete'])
      expect(ctx.rows.get('member-1')!.isProcessing).toBe(false) // not left spinning
    })

    it('a held error is not replayed when the fetched copy already finished (no second error)', async () => {
      let resolveFetch!: (s: FakeSession) => void
      const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
      ctx.deliver({ type: 'error', sessionId: 'member-1' })
      resolveFetch({ ...memberOnServer, isProcessing: false, errors: 1 }) // already includes the error
      await tick()
      expect(ctx.calls.processed).toEqual([])
      expect(ctx.rows.get('member-1')!.errors).toBe(1)
    })

    it('a held error is replayed when the fetched copy predates it', async () => {
      let resolveFetch!: (s: FakeSession) => void
      const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
      ctx.deliver({ type: 'error', sessionId: 'member-1' })
      resolveFetch({ ...memberOnServer, isProcessing: true })
      await tick()
      expect(ctx.rows.get('member-1')).toMatchObject({ errors: 1, isProcessing: false })
    })
  })

  describe('session_deleted', () => {
    it('a fetch that resolves after the delete does not bring the session back, and nothing replays', async () => {
      let resolveFetch!: (s: FakeSession) => void
      const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
      ctx.deliver({ type: 'session_created', sessionId: 'member-1' })
      ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'X' } })
      ctx.deliver({ type: 'session_deleted', sessionId: 'member-1' })

      resolveFetch(memberOnServer)
      await tick()
      expect(ctx.rows.size).toBe(0)
      expect(ctx.calls.added).toEqual([])
      expect(ctx.calls.processed).toEqual(['session_deleted']) // only the delete itself
    })

    it('late events for a deleted id neither fetch nor build a row', async () => {
      const ctx = setup(async () => memberOnServer)
      ctx.deliver({ type: 'session_deleted', sessionId: 'member-1' })
      ctx.deliver({ type: 'complete', sessionId: 'member-1' })
      ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1' })
      await tick()
      expect(ctx.calls.fetches).toEqual([])
      expect(ctx.rows.size).toBe(0)
      expect(ctx.blankRowsSeen).toEqual([])
    })
  })

  describe('bounds', () => {
    it('cools down an id whose fetch failed, so repeated events do not refetch; session_created retries', async () => {
      const ctx = setup(async () => { throw new Error('boom') }, { failureCooldownMs: 10_000 })
      ctx.deliver({ type: 'complete', sessionId: 'a' })
      await tick()
      for (let i = 0; i < 20; i++) ctx.deliver({ type: 'name_changed', sessionId: 'a' })
      await tick()
      expect(ctx.calls.fetches).toEqual(['a'])
      expect(ctx.calls.listRefreshes).toHaveLength(1)

      ctx.advance(10_001)
      ctx.deliver({ type: 'name_changed', sessionId: 'a' })
      await tick()
      expect(ctx.calls.fetches).toEqual(['a', 'a'])

      ctx.deliver({ type: 'session_created', sessionId: 'a' }) // explicit create always retries
      await tick()
      expect(ctx.calls.fetches).toEqual(['a', 'a', 'a'])
    })

    it('a null fetch also cools down', async () => {
      const ctx = setup(async () => null, { failureCooldownMs: 10_000 })
      ctx.deliver({ type: 'complete', sessionId: 'a' })
      await tick()
      ctx.deliver({ type: 'complete', sessionId: 'a' })
      await tick()
      expect(ctx.calls.fetches).toEqual(['a'])
    })

    it('does not hold events for an id on cooldown, so a later lookup replays nothing stale', async () => {
      let attempt = 0
      const ctx = setup(async () => {
        if (attempt++ === 0) throw new Error('boom')
        return { ...memberOnServer, isProcessing: true }
      }, { failureCooldownMs: 10_000 })

      ctx.deliver({ type: 'complete', sessionId: 'member-1' })
      await tick()
      expect(ctx.calls.fetches).toEqual(['member-1'])

      // During the cooldown nothing starts a lookup, so nothing may be kept for a later one
      ctx.deliver({ type: 'error', sessionId: 'member-1' })
      ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'Stale' } })
      await tick()
      expect(ctx.calls.fetches).toEqual(['member-1'])

      ctx.advance(10_001)
      ctx.deliver({ type: 'session_created', sessionId: 'member-1' })
      await tick()

      expect(ctx.rows.get('member-1')).toEqual({ ...memberOnServer, isProcessing: true })
      expect(ctx.calls.processed).toEqual([]) // no stale error / name_changed applied to the new turn
      expect(ctx.blankRowsSeen).toEqual([])
    })

    it('bounds the number of ids with held events', async () => {
      const ctx = setup(() => new Promise<FakeSession | null>(() => {}), { fetchTimeoutMs: 60_000 })
      for (let i = 0; i < 700; i++) ctx.deliver({ type: 'name_changed', sessionId: `s-${i}` })
      expect(ctx.gate.heldIdCount()).toBeLessThanOrEqual(500)
    })

    it('a lookup for an ordinary event does not overwrite a row that appeared meanwhile', async () => {
      let resolveFetch!: (s: FakeSession) => void
      const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
      ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'Old' } })
      ctx.rows.set('member-1', { id: 'member-1', name: 'Newer' }) // e.g. a list refresh landed first
      resolveFetch({ ...memberOnServer, name: 'Snapshot' })
      await tick()
      expect(ctx.rows.get('member-1')!.name).toBe('Newer')
      expect(ctx.calls.added).toEqual([])
      expect(ctx.calls.processed).toEqual([]) // held events predate the row
    })

    it('re-pulls pending permissions after a failed lookup, since held prompts are dropped', async () => {
      const ctx = setup(async () => { throw new Error('boom') })
      ctx.deliver({ type: 'permission_request', sessionId: 'member-1' })
      await tick()
      expect(ctx.calls.permissionRefreshes).toBe(1)
      expect(ctx.calls.listRefreshes).toEqual(['session-created-recovery'])
    })

    it('abandons a fetch that never resolves: recovers, clears held events, builds no row', async () => {
      const ctx = setup(() => new Promise<FakeSession | null>(() => {}), { fetchTimeoutMs: 20 })
      ctx.deliver({ type: 'name_changed', sessionId: 'a', changes: { name: 'X' } })
      await new Promise((r) => setTimeout(r, 60))
      expect(ctx.gate.isHydrating('a')).toBe(false)
      expect(ctx.calls.listRefreshes).toEqual(['session-created-recovery'])
      expect(ctx.calls.processed).toEqual([])
      expect(ctx.rows.size).toBe(0)
      expect(ctx.calls.errors).toHaveLength(1)
    })

    it('caps the events held per id, keeping the newest', async () => {
      let resolveFetch!: (s: FakeSession) => void
      const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
      const total = HYDRATION_MAX_HELD_EVENTS + 25
      for (let i = 0; i < total; i++) ctx.deliver({ type: 'name_changed', sessionId: 'a', changes: { name: `n${i}` } })
      resolveFetch({ id: 'a' })
      await tick()
      expect(ctx.calls.processed).toHaveLength(HYDRATION_MAX_HELD_EVENTS)
      expect(ctx.rows.get('a')!.name).toBe(`n${total - 1}`)
    })
  })

  it('classifies which events are held for replay', () => {
    for (const t of ['session_metadata_changed', 'name_changed', 'labels_changed', 'session_status_changed', 'session_flagged',
      'session_unflagged', 'title_generated', 'permission_request', 'credential_request', 'auth_request', 'complete', 'error']) {
      expect(isReplayableWhenUnknown(t)).toBe(true)
    }
    for (const t of ['text_delta', 'text_complete', 'async_operation', 'tool_start']) {
      expect(isReplayableWhenUnknown(t)).toBe(false)
    }
  })
})

/**
 * The App.tsx wiring: the gate on a real jotai store, filled from `getSessionMetadata` only. There is
 * deliberately no `getSessionMessages` on the fake API besides a spy that fails the test (#104, #172):
 * a window must not pull the transcript of a session it only heard about.
 */
describe('session event gate on the renderer store: metadata only (#54, #104)', () => {
  const memberMeta = {
    id: 'member-1',
    workspaceId: 'ws-1',
    name: 'Security review',
    parentSessionId: 'lead-1',
    team: { teamId: 'software', role: 'member' },
    delegation: { kind: 'assign' },
    labels: ['review'],
    messages: [],
    messageCount: 12,
    preview: 'Looking at the diff',
    permissionMode: 'ask',
    supportsBranching: true,
  } as unknown as Session

  function wire(getMetadata: (id: string) => Promise<Session | null>) {
    const store = createStore()
    store.set(sessionMetaMapAtom, new Map())
    store.set(loadedSessionsAtom, new Set<string>())
    const fetched = { metadata: [] as string[], messages: [] as string[] }
    const processed: string[] = []
    const gate = createSessionStoreEventGate<Session, FakeEvent>({
      fetchMetadata: (id) => { fetched.metadata.push(id); return getMetadata(id) },
      isKnown: (id) => !!store.get(sessionAtomFamily(id)) || store.get(sessionMetaMapAtom).has(id),
      applyMetadata: (s) => applyCreatedSessionMetadata(store, s),
      syncSessionOptions: () => {},
      refreshPendingPermissions: () => {},
      refreshSessionList: () => {},
      isPrivateLockedError: () => false,
      logError: () => {},
      processEvent: (e) => { processed.push(e.type) },
    })
    return { store, gate, fetched, processed }
  }

  it('session_created for a session nobody opens fills the row from metadata and never fetches messages', async () => {
    const ctx = wire(async () => memberMeta)
    expect(ctx.gate.route({ type: 'session_created', sessionId: 'member-1' })).toBe('handled')
    ctx.gate.route({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: undefined } })
    await tick()

    const meta = ctx.store.get(sessionMetaMapAtom).get('member-1')
    expect(meta).toMatchObject({ name: 'Security review', parentSessionId: 'lead-1', messageCount: 12, preview: 'Looking at the diff', labels: ['review'] })
    expect((meta as { team?: unknown }).team).toMatchObject({ teamId: 'software' })
    // No transcript: messages stay empty and the session stays unloaded until a panel opens it
    expect(ctx.store.get(sessionAtomFamily('member-1'))?.messages).toEqual([])
    expect(ctx.store.get(loadedSessionsAtom).has('member-1')).toBe(false)
    expect(ctx.fetched).toEqual({ metadata: ['member-1'], messages: [] })
    expect(ctx.processed).toEqual(['session_metadata_changed']) // held, replayed once the row exists
  })

  it('an event for an unknown id fetches metadata, builds no blank row, and a missing session adds nothing', async () => {
    const ctx = wire(async () => null)
    ctx.gate.route({ type: 'name_changed', sessionId: 'ghost' })
    await tick()
    expect(ctx.store.get(sessionMetaMapAtom).has('ghost')).toBe(false)
    expect(ctx.fetched.messages).toEqual([])
    expect(ctx.processed).toEqual([])
  })
})
