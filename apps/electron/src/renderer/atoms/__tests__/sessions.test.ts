import { afterEach, describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import { handleInterrupted, handleUserMessage } from '../../event-processor/handlers/session'
import type { Message, Session } from '../../../shared/types'
import { buildDelegationRowsFromIndex } from '../../components/teams/chat/team-chat-helpers'
import {
  sessionAtomFamily,
  delegationIndexAtom,
  updateSessionMetaAtom,
  removeSessionAtom,
  sessionMetaMapAtom,
  sessionIdsAtom,
  loadedSessionsAtom,
  ensureSessionMessagesLoadedAtom,
  forceSessionMessagesReloadAtom,
  refreshSessionsMetadataAtom,
  initializeSessionsAtom,
  replaceLoadedSessionAtom,
  updateSessionAtom,
  sessionMetaEqual,
} from '../sessions'

function msg(id: string, role: Message['role'] = 'user'): Message {
  return {
    id,
    role,
    content: `content:${id}`,
    timestamp: Date.now(),
  }
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: overrides.id ?? 'session-1',
    workspaceId: overrides.workspaceId ?? 'workspace-1',
    messages: overrides.messages ?? [],
    permissionMode: overrides.permissionMode ?? 'ask',
    supportsBranching: overrides.supportsBranching ?? true,
    ...overrides,
  } as Session
}

describe('incremental delegation index', () => {
  it('updates individual sessions without scanning metadata and isolates stores', () => {
    const first = createStore()
    const second = createStore()
    const child = makeSession({ id: 'child', parentSessionId: 'root', delegation: {
      kind: 'member', status: 'running', title: 'Task', task: 'Task', startedAt: 1, updatedAt: 1,
    } } as Partial<Session>)
    first.set(replaceLoadedSessionAtom, makeSession({ id: 'plain' }))
    first.set(replaceLoadedSessionAtom, child)
    const initial = first.get(delegationIndexAtom)
    expect(initial.get('root')?.map(s => s.id)).toEqual(['child'])
    expect(second.get(delegationIndexAtom).size).toBe(0)
    first.get(sessionMetaMapAtom).values = () => { throw new Error('metadata scan') }
    first.set(updateSessionMetaAtom, 'plain', { isProcessing: true })
    expect(first.get(delegationIndexAtom)).toBe(initial)
    first.set(updateSessionMetaAtom, 'child', { parentSessionId: 'other', isPrivate: true })
    expect(first.get(delegationIndexAtom).has('root')).toBe(false)
    expect(first.get(delegationIndexAtom).get('other')?.[0]?.isPrivate).toBe(true)
    expect(buildDelegationRowsFromIndex('other', first.get(delegationIndexAtom), true)).toEqual([])
    expect(buildDelegationRowsFromIndex('other', first.get(delegationIndexAtom), false).map(row => row.session.id)).toEqual(['child'])
    first.set(removeSessionAtom, 'child')
    expect(first.get(delegationIndexAtom).size).toBe(0)
    expect(second.get(delegationIndexAtom).size).toBe(0)
    const childMeta = { ...first.get(sessionMetaMapAtom).get('plain')!, id: 'replacement', parentSessionId: 'root', delegation: child.delegation }
    first.set(sessionMetaMapAtom, new Map([['replacement', childMeta]]))
    expect(first.get(delegationIndexAtom).get('root')?.[0]?.id).toBe('replacement')
  })
})

describe('session message loading atoms', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

  afterEach(() => {
    if (originalWindow) {
      Object.defineProperty(globalThis, 'window', originalWindow)
    } else {
      // @ts-expect-error test cleanup for window shim
      delete globalThis.window
    }
  })

  it('keeps a processing event received after the transcript request started', async () => {
    const store = createStore()
    const id = 'queue-race'
    const queued = { ...msg('server'), id: 'local', serverMessageId: 'server', timestamp: 100, isQueued: true }
    let resolve!: (session: Session) => void
    globalThis.window = { electronAPI: { getSessionMessages: () => new Promise<Session>(r => { resolve = r }) } } as unknown as typeof window
    store.set(sessionAtomFamily(id), makeSession({ id, isProcessing: true, messages: [queued] }))
    const request = store.set(ensureSessionMessagesLoadedAtom, id)
    store.set(sessionAtomFamily(id), makeSession({ id, isProcessing: true, messages: [{ ...queued, isQueued: false, timestamp: 200 }] }))
    resolve(makeSession({ id, isProcessing: true, messages: [{ ...queued, id: 'server', isQueued: true }] }))
    const result = await request
    expect(result?.messages[0]).toMatchObject({ id: 'local', serverMessageId: 'server', isQueued: false, timestamp: 200 })
  })

  it('uses server queue state when the local message did not change during the request', async () => {
    const store = createStore()
    const id = 'queue-snapshot'
    const queued = { ...msg('server'), id: 'local', serverMessageId: 'server', isQueued: true }
    const remote = makeSession({ id, isProcessing: true, messages: [{ ...queued, id: 'server', isQueued: false }] })
    globalThis.window = { electronAPI: { getSessionMessages: async () => remote } } as unknown as typeof window
    store.set(sessionAtomFamily(id), makeSession({ id, isProcessing: true, messages: [queued] }))
    const result = await store.set(ensureSessionMessagesLoadedAtom, id)
    expect(result?.messages[0]).toMatchObject({ id: 'local', isQueued: false })
  })

  for (const force of [false, true]) {
    it(`does not restore a stopped queue from an in-flight ${force ? 'force refresh' : 'first load'}`, async () => {
      const store = createStore()
      const id = `stop-${force}`
      const queued = { ...msg('server'), id: 'local', serverMessageId: 'server', isQueued: true }
      const initial = makeSession({ id, isProcessing: true, messages: [msg('original'), queued] })
      let resolve!: (session: Session) => void
      globalThis.window = { electronAPI: { getSessionMessages: () => new Promise<Session>(r => { resolve = r }) } } as unknown as typeof window
      store.set(sessionAtomFamily(id), initial)
      if (force) store.set(loadedSessionsAtom, new Set([id]))
      const request = store.set(force ? forceSessionMessagesReloadAtom : ensureSessionMessagesLoadedAtom, id)
      const stopped = handleInterrupted({ session: initial, streaming: null } as any, {
        type: 'interrupted', sessionId: id, message: msg('interrupted', 'info'), queuedMessages: [queued.content],
      } as any)
      store.set(sessionAtomFamily(id), stopped.state.session)
      resolve(makeSession({ id, isProcessing: true, messages: [msg('original'), { ...queued, id: 'server' }] }))
      const result = await request
      expect(result?.messages.map(m => m.id)).toEqual(['original', 'interrupted'])
      expect(stopped.effects).toEqual([{ type: 'restore_input', text: queued.content }])
    })
  }

  it('keeps processing for a queue entry first observed while the request was in flight', async () => {
    const store = createStore()
    const id = 'new-queue-during-load'
    const initial = makeSession({ id, isProcessing: true, messages: [msg('original')] })
    let resolve!: (session: Session) => void
    globalThis.window = { electronAPI: { getSessionMessages: () => new Promise<Session>(r => { resolve = r }) } } as unknown as typeof window
    store.set(sessionAtomFamily(id), initial)
    const request = store.set(ensureSessionMessagesLoadedAtom, id)
    const message = { ...msg('server'), timestamp: 100 }
    const queued = handleUserMessage({ session: initial, streaming: null } as any, { type: 'user_message', sessionId: id, message, status: 'queued' } as any)
    const processing = handleUserMessage(queued.state, { type: 'user_message', sessionId: id, message: { ...message, timestamp: 200 }, status: 'processing' } as any)
    store.set(sessionAtomFamily(id), processing.state.session)
    resolve(makeSession({ id, isProcessing: true, messages: [msg('original'), { ...message, isQueued: true }] }))
    const result = await request
    expect(result?.messages[1]).toMatchObject({ id: 'server', isQueued: false, timestamp: 200 })
    expect(result?.messages).toHaveLength(2)
  })

  it('matches a newly assigned server ID during an in-flight load without duplication', async () => {
    const store = createStore()
    const id = 'canonical-during-load'
    const pending = { ...msg('local'), isPending: true, isQueued: true, timestamp: 100 }
    const initial = makeSession({ id, isProcessing: true, messages: [pending] })
    let resolve!: (session: Session) => void
    globalThis.window = { electronAPI: { getSessionMessages: () => new Promise<Session>(r => { resolve = r }) } } as unknown as typeof window
    store.set(sessionAtomFamily(id), initial)
    const request = store.set(ensureSessionMessagesLoadedAtom, id)
    const message = { ...msg('server'), timestamp: 200 }
    const processing = handleUserMessage({ session: initial, streaming: null } as any, {
      type: 'user_message', sessionId: id, message, status: 'processing', optimisticMessageId: 'local',
    } as any)
    store.set(sessionAtomFamily(id), processing.state.session)
    resolve(makeSession({ id, isProcessing: true, messages: [{ ...message, isQueued: true, timestamp: 100 }] }))
    const result = await request
    expect(result?.messages).toHaveLength(1)
    expect(result?.messages[0]).toMatchObject({ id: 'local', serverMessageId: 'server', isQueued: false, timestamp: 200 })
  })

  it('does not resurrect a removed queue when no live messages remain', async () => {
    const store = createStore()
    const id = 'empty-after-stop'
    const queued = { ...msg('local'), serverMessageId: 'server', isQueued: true }
    const initial = makeSession({ id, isProcessing: true, messages: [queued] })
    let resolve!: (session: Session) => void
    globalThis.window = { electronAPI: { getSessionMessages: () => new Promise<Session>(r => { resolve = r }) } } as unknown as typeof window
    store.set(sessionAtomFamily(id), initial)
    const request = store.set(ensureSessionMessagesLoadedAtom, id)
    store.set(sessionAtomFamily(id), makeSession({ id, isProcessing: false, messages: [] }))
    resolve(makeSession({ id, isProcessing: true, messages: [{ ...queued, id: 'server' }] }))
    expect((await request)?.messages).toEqual([])
  })

  it('restores the other browser prompt even when tool events arrived before first open', async () => {
    const store = createStore()
    const id = 'other-device'
    const tool = { ...msg('local-tool', 'tool'), toolUseId: 'call', content: 'running' }
    const remote = makeSession({ id, isProcessing: true, messages: [
      msg('history'), msg('phone-prompt'), { ...tool, id: 'remote-tool' },
    ] })
    globalThis.window = { electronAPI: { getSessionMessages: async () => remote } } as unknown as typeof window
    store.set(sessionAtomFamily(id), makeSession({ id, isProcessing: true, messages: [tool] }))
    const request = store.set(ensureSessionMessagesLoadedAtom, id)
    const delta = { ...msg('live', 'assistant'), isStreaming: true }
    store.set(sessionAtomFamily(id), makeSession({ id, isProcessing: true, messages: [tool, delta] }))
    const result = await request
    expect(result?.messages.map(m => m.content)).toEqual(remote.messages.map(m => m.content).concat(delta.content))
    expect(result?.messages.at(-1)).toBe(delta)
  })

  it('keeps late live output and avoids duplicating the optimistic prompt during load', async () => {
    const store = createStore()
    const id = 'late-output'
    const prompt = msg('prompt')
    const live = { ...prompt, id: 'local', serverMessageId: prompt.id }
    const delta = { ...msg('delta', 'assistant'), isStreaming: true }
    const remote = makeSession({ id, isProcessing: true, messages: [msg('older'), prompt] })
    globalThis.window = { electronAPI: { getSessionMessages: async () => remote } } as unknown as typeof window
    store.set(sessionAtomFamily(id), makeSession({ id, isProcessing: true, messages: [live, delta] }))
    const result = await store.set(ensureSessionMessagesLoadedAtom, id)
    expect(result?.messages.map(m => m.id)).toEqual(['older', 'local', 'delta'])
  })

  it('stops a stale loading indicator when the server already finished', async () => {
    const store = createStore()
    const id = 'missed-completion'
    const active = makeSession({ id, isProcessing: true, messages: [msg('partial')] })
    store.set(sessionAtomFamily(id), active)
    store.set(sessionMetaMapAtom, new Map([[id, active]]))
    const complete = makeSession({ id, isProcessing: false, messages: [msg('prompt'), msg('reply', 'assistant')] })
    globalThis.window = { electronAPI: { getSessionMessages: async () => complete } } as unknown as typeof window
    const result = await store.set(ensureSessionMessagesLoadedAtom, id)
    expect(result?.messages).toEqual(complete.messages)
    expect(result?.isProcessing).toBe(false)
    expect(store.get(sessionMetaMapAtom).get(id)?.isProcessing).toBe(false)
  })

  it('replaceLoadedSessionAtom marks authoritative full sessions as loaded', () => {
    const store = createStore()
    const sessionId = 'session-1'

    store.set(replaceLoadedSessionAtom, makeSession({
      id: sessionId,
      messages: [msg('m1'), msg('m2', 'assistant')],
    }))

    expect(store.get(loadedSessionsAtom).has(sessionId)).toBe(true)
    expect(store.get(sessionAtomFamily(sessionId))?.messages.map((message) => message.id)).toEqual(['m1', 'm2'])
    expect(store.get(sessionMetaMapAtom).get(sessionId)?.messageCount).toBe(2)
  })

  it('forceSessionMessagesReloadAtom reloads an empty-but-loaded session', async () => {
    const store = createStore()
    const sessionId = 'session-1'
    const calls: string[] = []

    globalThis.window = {
      electronAPI: {
        getSessionMessages: async (id: string) => {
          calls.push(id)
          return makeSession({
            id,
            messages: [msg('m1'), msg('m2', 'assistant')],
          })
        },
      },
    } as unknown as typeof window

    store.set(sessionAtomFamily(sessionId), makeSession({ id: sessionId, messages: [] }))
    store.set(loadedSessionsAtom, new Set([sessionId]))

    const normalResult = await store.set(ensureSessionMessagesLoadedAtom, sessionId)
    expect(calls).toEqual([])
    expect(normalResult?.messages).toHaveLength(0)

    const forcedResult = await store.set(forceSessionMessagesReloadAtom, sessionId)
    expect(calls).toEqual([sessionId])
    expect(forcedResult?.messages.map((message) => message.id)).toEqual(['m1', 'm2'])
    expect(store.get(sessionAtomFamily(sessionId))?.messages.map((message) => message.id)).toEqual(['m1', 'm2'])
    expect(store.get(loadedSessionsAtom).has(sessionId)).toBe(true)
  })

  it('does not mark stale empty-response fallback as loaded', async () => {
    const store = createStore()
    const sessionId = 'session-1'
    const calls: string[] = []

    globalThis.window = {
      electronAPI: {
        getSessionMessages: async (id: string) => {
          calls.push(id)
          if (calls.length === 1) {
            return makeSession({ id, messages: [] })
          }
          return makeSession({
            id,
            messages: [msg('m1'), msg('m2', 'assistant')],
          })
        },
      },
    } as unknown as typeof window

    store.set(sessionAtomFamily(sessionId), makeSession({
      id: sessionId,
      messages: [msg('local-1'), msg('local-2', 'assistant')],
    }))

    const firstResult = await store.set(ensureSessionMessagesLoadedAtom, sessionId)
    expect(firstResult?.messages.map((message) => message.id)).toEqual(['local-1', 'local-2'])
    expect(store.get(loadedSessionsAtom).has(sessionId)).toBe(false)

    const secondResult = await store.set(forceSessionMessagesReloadAtom, sessionId)
    expect(calls).toEqual([sessionId, sessionId])
    expect(secondResult?.messages.map((message) => message.id)).toEqual(['m1', 'm2'])
    expect(store.get(loadedSessionsAtom).has(sessionId)).toBe(true)
  })
})

describe('refreshSessionsMetadataAtom', () => {
  it('preserves messages for already-loaded sessions', () => {
    const store = createStore()
    const existingMessages = [msg('m1'), msg('m2', 'assistant')]

    // Pre-populate: session has messages and is marked loaded
    store.set(sessionAtomFamily('s1'), makeSession({ id: 's1', messages: existingMessages }))
    store.set(loadedSessionsAtom, new Set(['s1']))

    // Refresh with metadata-only payload (empty messages, like getSessions returns)
    const freshSessions = [makeSession({ id: 's1', messages: [] })]
    store.set(refreshSessionsMetadataAtom, {
      sessions: freshSessions,
      loadedSessionIds: new Set(['s1']),
    })

    // Messages should be preserved from the existing atom
    const session = store.get(sessionAtomFamily('s1'))
    expect(session?.messages.map(m => m.id)).toEqual(['m1', 'm2'])
  })

  it('marks sessions as unloaded when atom was cleared but loadedSessionIds still tracked them', () => {
    const store = createStore()

    // Session was previously loaded, but its atom was cleared (e.g., by remove + re-add)
    // while loadedSessionsAtom still tracks it. The atom value is null.
    store.set(loadedSessionsAtom, new Set(['s1']))
    // sessionAtomFamily('s1') defaults to null — no store.set needed

    // Refresh — s1 is in loadedSessionIds but current atom is null,
    // so shouldPreserveMessages is false. Since it was in loadedSessionIds,
    // it should be removed so lazy-loading re-fetches messages.
    const freshSessions = [makeSession({ id: 's1', messages: [] })]
    store.set(refreshSessionsMetadataAtom, {
      sessions: freshSessions,
      loadedSessionIds: new Set(['s1']),
    })

    expect(store.get(loadedSessionsAtom).has('s1')).toBe(false)
  })

  it('removes stale sessions from all atoms', () => {
    const store = createStore()

    // Initialize with two sessions via initializeSessionsAtom
    store.set(initializeSessionsAtom, [
      makeSession({ id: 's1' }),
      makeSession({ id: 's2' }),
    ])
    expect(store.get(sessionMetaMapAtom).size).toBe(2)
    expect(store.get(sessionIdsAtom)).toContain('s2')

    // Refresh with only s1 — s2 should be removed
    store.set(refreshSessionsMetadataAtom, {
      sessions: [makeSession({ id: 's1' })],
      loadedSessionIds: new Set<string>(),
    })

    expect(store.get(sessionMetaMapAtom).has('s2')).toBe(false)
    expect(store.get(sessionIdsAtom)).not.toContain('s2')
    expect(store.get(sessionAtomFamily('s2'))).toBe(null)
  })

  it('preserves omitted sessions when removeMissing is false', () => {
    const store = createStore()

    store.set(initializeSessionsAtom, [
      makeSession({ id: 's1', name: 'First', lastMessageAt: 200 }),
      makeSession({ id: 's2', name: 'Second', lastMessageAt: 100 }),
    ])

    const result = store.set(refreshSessionsMetadataAtom, {
      sessions: [makeSession({ id: 's1', name: 'First refreshed', lastMessageAt: 300 })],
      loadedSessionIds: new Set<string>(),
      removeMissing: false,
    })

    expect(result.has('s1')).toBe(true)
    expect(result.has('s2')).toBe(true)
    expect(result.get('s1')?.name).toBe('First refreshed')
    expect(result.get('s2')?.name).toBe('Second')

    const storeMap = store.get(sessionMetaMapAtom)
    expect(storeMap.has('s2')).toBe(true)
    expect(store.get(sessionIdsAtom)).toEqual(['s1', 's2'])
    expect(store.get(sessionAtomFamily('s2'))?.name).toBe('Second')
  })

  it('non-destructive refresh still preserves loaded messages for returned sessions', () => {
    const store = createStore()
    const existingMessages = [msg('m1'), msg('m2', 'assistant')]

    store.set(initializeSessionsAtom, [
      makeSession({ id: 's1', name: 'First', messages: [] }),
      makeSession({ id: 's2', name: 'Second', messages: [] }),
    ])
    store.set(sessionAtomFamily('s1'), makeSession({ id: 's1', name: 'First', messages: existingMessages }))
    store.set(loadedSessionsAtom, new Set(['s1']))

    store.set(refreshSessionsMetadataAtom, {
      sessions: [makeSession({ id: 's1', name: 'First refreshed', messages: [] })],
      loadedSessionIds: new Set(['s1']),
      removeMissing: false,
    })

    expect(store.get(sessionAtomFamily('s1'))?.messages.map(m => m.id)).toEqual(['m1', 'm2'])
    expect(store.get(sessionMetaMapAtom).get('s1')?.name).toBe('First refreshed')
    expect(store.get(sessionMetaMapAtom).get('s2')?.name).toBe('Second')
  })

  it('updates metadata map and returns it', () => {
    const store = createStore()

    const sessions = [
      makeSession({ id: 's1', name: 'First' }),
      makeSession({ id: 's2', name: 'Second' }),
    ]

    const result = store.set(refreshSessionsMetadataAtom, {
      sessions,
      loadedSessionIds: new Set<string>(),
    })

    // Returned map matches store state
    expect(result.size).toBe(2)
    expect(result.get('s1')?.name).toBe('First')
    expect(result.get('s2')?.name).toBe('Second')

    // Store is consistent
    const storeMap = store.get(sessionMetaMapAtom)
    expect(storeMap.size).toBe(2)
    expect(storeMap.get('s1')?.name).toBe('First')

    // IDs are set
    expect(store.get(sessionIdsAtom)).toHaveLength(2)
  })
})

describe('updateSessionAtom meta writes', () => {
  it('does not replace the meta map or the meta object when only message content changed (streamed delta)', () => {
    const store = createStore()
    store.set(replaceLoadedSessionAtom, makeSession({ id: 's1', messages: [msg('m1'), msg('m2', 'assistant')] }))
    const mapBefore = store.get(sessionMetaMapAtom)
    const metaBefore = mapBefore.get('s1')

    let metaWrites = 0
    const unsubscribe = store.sub(sessionMetaMapAtom, () => { metaWrites++ })
    store.set(updateSessionAtom, 's1', (prev) => {
      const messages = [...prev!.messages]
      messages[1] = { ...messages[1]!, content: 'content:m2 and more streamed text' }
      return { ...prev!, messages }
    })
    unsubscribe()

    expect(metaWrites).toBe(0)
    expect(store.get(sessionMetaMapAtom)).toBe(mapBefore)
    expect(store.get(sessionMetaMapAtom).get('s1')).toBe(metaBefore)
    expect(store.get(sessionAtomFamily('s1'))?.messages[1]?.content).toContain('streamed text')
  })

  it('still updates the meta when a listed field changes', () => {
    const store = createStore()
    store.set(replaceLoadedSessionAtom, makeSession({ id: 's1', messages: [msg('m1')] }))
    const mapBefore = store.get(sessionMetaMapAtom)

    store.set(updateSessionAtom, 's1', (prev) => ({ ...prev!, name: 'Renamed' }))
    expect(store.get(sessionMetaMapAtom)).not.toBe(mapBefore)
    expect(store.get(sessionMetaMapAtom).get('s1')?.name).toBe('Renamed')

    // a new message changes messageCount
    const mapRenamed = store.get(sessionMetaMapAtom)
    store.set(updateSessionAtom, 's1', (prev) => ({ ...prev!, messages: [...prev!.messages, msg('m2', 'assistant')] }))
    expect(store.get(sessionMetaMapAtom)).not.toBe(mapRenamed)
    expect(store.get(sessionMetaMapAtom).get('s1')?.messageCount).toBe(2)
  })

  it('creates the meta entry for a session that has none yet', () => {
    const store = createStore()
    store.set(updateSessionAtom, 'fresh', () => makeSession({ id: 'fresh', messages: [msg('m1')] }))
    expect(store.get(sessionMetaMapAtom).get('fresh')?.messageCount).toBe(1)
  })

  it('sessionMetaEqual compares keys shallowly', () => {
    const labels = ['a']
    const a = { id: 'x', labels } as never
    expect(sessionMetaEqual(a, { id: 'x', labels } as never)).toBe(true)
    expect(sessionMetaEqual(a, { id: 'x', labels: ['a'] } as never)).toBe(false)
    expect(sessionMetaEqual(a, { id: 'x' } as never)).toBe(false)
    expect(sessionMetaEqual(a, { id: 'x', labels, extra: 1 } as never)).toBe(false)
  })
})
