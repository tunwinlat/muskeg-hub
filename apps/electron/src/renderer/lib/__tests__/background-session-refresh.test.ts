import { describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import type { Message, Session } from '../../../shared/types'
import { routes, type ViewRoute } from '../../../shared/routes'
import { panelStackAtom, type PanelStackEntry } from '../../atoms/panel-stack'
import { acceptPrivateUnlockAtom, pendingPrivateLocksAtom, privateUnlockedWorkspacesAtom } from '../../atoms/private-sessions'
import { extractSessionMeta, reconnectGenerationAtom, loadedSessionsAtom, sessionAtomFamily, sessionMetaMapAtom, windowWorkspaceIdAtom } from '../../atoms/sessions'
import { addCreatedSessionFromMetadata, applyCreatedSessionMetadata, isSessionOnScreen, refreshOffScreenSessionMetadata } from '../background-session-refresh'

import { createVisibleSessionSync } from '../visible-session-sync'

const WS = 'ws-1'
type Store = ReturnType<typeof createStore>

function msg(id: string): Message {
  return { id, role: 'user', content: `content:${id}`, timestamp: 1 }
}

function session(overrides: Partial<Session> & { privateLocked?: boolean } = {}): Session {
  return { id: 's1', workspaceId: WS, messages: [], permissionMode: 'ask', supportsBranching: true, ...overrides } as Session
}

function seed(store: Store, sessions: Session[], loaded: string[] = []) {
  const map = new Map()
  for (const s of sessions) {
    store.set(sessionAtomFamily(s.id), s)
    map.set(s.id, extractSessionMeta(s))
  }
  store.set(sessionMetaMapAtom, map)
  store.set(loadedSessionsAtom, new Set(loaded))
}

function panel(id: string, route: string): PanelStackEntry {
  return { id, route: route as ViewRoute, proportion: 1, panelType: 'session', laneId: 'main' }
}

/** A metadata fetcher that records its calls. Anything that fetched messages would need `window.electronAPI`, which these tests don't define. */
function fetcher(answer: Session | null | Error) {
  const calls: string[] = []
  return {
    calls,
    fetchMetadata: async (id: string) => {
      calls.push(id)
      if (answer instanceof Error) throw answer
      return answer
    },
  }
}

describe('isSessionOnScreen', () => {
  it('is true for a session in any open panel and false for the rest', () => {
    const store = createStore()
    store.set(panelStackAtom, [panel('a', routes.view.allSessions('s1')), panel('b', routes.view.allSessions('s2'))])
    expect(isSessionOnScreen(store, 's1')).toBe(true)
    expect(isSessionOnScreen(store, 's2')).toBe(true)
    expect(isSessionOnScreen(store, 's3')).toBe(false)
  })
})

describe('refreshOffScreenSessionMetadata', () => {
  it('clears a finished session\'s stuck state from metadata, and drops its stale messages for the next open', async () => {
    const store = createStore()
    seed(store, [session({ isProcessing: true, messages: [msg('m1'), msg('m2')] })], ['s1'])
    const finished: string[] = []
    const { calls, fetchMetadata } = fetcher(session({ isProcessing: false, messageCount: 2 }))

    const result = await refreshOffScreenSessionMetadata(store, 's1', { fetchMetadata, onNoLongerProcessing: id => finished.push(id) })

    expect(result).toBe('refreshed')
    expect(calls).toEqual(['s1'])
    expect(finished).toEqual(['s1'])
    expect(store.get(sessionMetaMapAtom).get('s1')?.isProcessing).toBe(false)
    expect(store.get(sessionAtomFamily('s1'))?.isProcessing).toBe(false)
    // Stale transcript released, and the next open fetches it
    expect(store.get(sessionAtomFamily('s1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('s1')).toBe(false)
  })

  it('keeps the messages of a session that is still running, and only applies its metadata', async () => {
    const store = createStore()
    seed(store, [session({ isProcessing: true, name: 'old', messages: [msg('m1')] })], ['s1'])
    const { fetchMetadata } = fetcher(session({ isProcessing: true, name: 'new' }))

    const result = await refreshOffScreenSessionMetadata(store, 's1', { fetchMetadata })

    expect(result).toBe('refreshed')
    expect(store.get(sessionAtomFamily('s1'))?.name).toBe('new')
    expect(store.get(sessionAtomFamily('s1'))?.messages.map(m => m.id)).toEqual(['m1'])
    expect(store.get(loadedSessionsAtom).has('s1')).toBe(true)
  })

  it('treats a redacted copy as Private locked: locks the workspace here and stores no content', async () => {
    const store = createStore()
    seed(store, [session({ isPrivate: true, isProcessing: true, name: 'Secret' })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    const { fetchMetadata } = fetcher(session({ isPrivate: true, privateLocked: true, isProcessing: true }))

    const result = await refreshOffScreenSessionMetadata(store, 's1', { fetchMetadata })

    expect(result).toBe('private_locked')
    expect(store.get(privateUnlockedWorkspacesAtom).has(WS)).toBe(false)
    expect(store.get(sessionAtomFamily('s1'))?.messages).toEqual([])
  })

  for (const transition of ['PIN grant', 'workspace switch away and back', 'reconnect'] as const) {
    it(`ignores a redacted reply from before a ${transition}`, async () => {
      const store = createStore()
      store.set(windowWorkspaceIdAtom, WS)
      seed(store, [session({ isPrivate: true, name: 'Secret', messages: [msg('m1')] })], ['s1'])
      store.set(acceptPrivateUnlockAtom, WS, 'original-grant')
      let resolve!: (value: Session) => void
      const pending = refreshOffScreenSessionMetadata(store, 's1', {
        fetchMetadata: () => new Promise<Session>(r => { resolve = r }),
      })
      switch (transition) {
        case 'PIN grant':
          store.set(acceptPrivateUnlockAtom, WS, 'new-grant')
          break
        case 'workspace switch away and back':
          store.set(windowWorkspaceIdAtom, 'another-workspace')
          store.set(windowWorkspaceIdAtom, WS)
          break
        case 'reconnect':
          store.set(reconnectGenerationAtom, n => n + 1)
          break
      }
      resolve(session({ isPrivate: true, privateLocked: true }))
      expect(await pending).toBe('failed')
      expect(store.get(privateUnlockedWorkspacesAtom).has(WS)).toBe(true)
      expect(store.get(sessionAtomFamily('s1'))?.messages).toHaveLength(1)
      expect(store.get(pendingPrivateLocksAtom).size).toBe(0)
    })
  }

  it('evicts cached private messages on an authoritative redacted reply', async () => {
    const store = createStore()
    seed(store, [session({ isPrivate: true, isProcessing: true, name: 'Secret', messages: [msg('m1')] })], ['s1'])
    store.set(acceptPrivateUnlockAtom, WS, 'current-grant')
    let clears = 0
    expect(await refreshOffScreenSessionMetadata(store, 's1', {
      fetchMetadata: async () => session({ isPrivate: true, privateLocked: true }),
      clearPrivateCaches: () => { clears++ },
    })).toBe('private_locked')
    expect(store.get(sessionAtomFamily('s1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('s1')).toBe(false)
    expect(store.get(privateUnlockedWorkspacesAtom).has(WS)).toBe(false)
    expect(store.get(pendingPrivateLocksAtom).size).toBe(0)
    expect(clears).toBe(1)
  })

  it('redacts a cached public row moved into Private while the workspace is already locked', async () => {
    const store = createStore()
    seed(store, [session({ name: 'Previous name', messages: [msg('m1')] })], ['s1'])
    expect(await refreshOffScreenSessionMetadata(store, 's1', {
      fetchMetadata: async () => session({ isPrivate: true, privateLocked: true }),
    })).toBe('private_locked')
    expect(store.get(sessionMetaMapAtom).get('s1')).toMatchObject({ isPrivate: true, privateLocked: true })
    expect(store.get(sessionAtomFamily('s1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('s1')).toBe(false)
    expect(store.get(pendingPrivateLocksAtom).size).toBe(0)
  })

  it('does not touch the session when it was opened while the request was in flight', async () => {
    const store = createStore()
    seed(store, [session({ isProcessing: true, messages: [msg('m1')] })], ['s1'])
    const { fetchMetadata } = fetcher(session({ isProcessing: false }))
    const pending = refreshOffScreenSessionMetadata(store, 's1', { fetchMetadata })
    store.set(panelStackAtom, [panel('a', routes.view.allSessions('s1'))])

    expect(await pending).toBe('failed')
    expect(store.get(sessionAtomFamily('s1'))?.messages.map(m => m.id)).toEqual(['m1'])
    expect(store.get(loadedSessionsAtom).has('s1')).toBe(true)
  })

  it('reports failure for an unknown session or a failing request, and changes nothing', async () => {
    const store = createStore()
    seed(store, [session({ isProcessing: true, messages: [msg('m1')] })], ['s1'])

    expect(await refreshOffScreenSessionMetadata(store, 's1', fetcher(null))).toBe('failed')
    const origError = console.error
    console.error = () => {}
    try {
      expect(await refreshOffScreenSessionMetadata(store, 's1', fetcher(new Error('boom')))).toBe('failed')
    } finally {
      console.error = origError
    }
    expect(store.get(sessionAtomFamily('s1'))?.messages.map(m => m.id)).toEqual(['m1'])
    expect(store.get(loadedSessionsAtom).has('s1')).toBe(true)
  })
})

describe('addCreatedSessionFromMetadata', () => {
  it('adds a new empty session as loaded, from metadata', async () => {
    const store = createStore()
    seed(store, [])
    const { calls, fetchMetadata } = fetcher(session({ id: 'new1', messageCount: 0 }))

    const added = await addCreatedSessionFromMetadata(store, 'new1', fetchMetadata)

    expect(added?.id).toBe('new1')
    expect(calls).toEqual(['new1'])
    expect(store.get(sessionMetaMapAtom).has('new1')).toBe(true)
    expect(store.get(loadedSessionsAtom).has('new1')).toBe(true)
  })

  it('leaves an empty but already running session unloaded: stream events before this window knew it were dropped (#54)', () => {
    const store = createStore()
    seed(store, [])
    applyCreatedSessionMetadata(store, session({ id: 'busy1', messageCount: 0, isProcessing: true }))

    expect(store.get(sessionMetaMapAtom).has('busy1')).toBe(true)
    expect(store.get(loadedSessionsAtom).has('busy1')).toBe(false)
  })

  it('adds a branch (a session that already has history) unloaded and without messages', async () => {
    const store = createStore()
    seed(store, [])
    const { fetchMetadata } = fetcher(session({ id: 'branch1', messageCount: 400 }))

    await addCreatedSessionFromMetadata(store, 'branch1', fetchMetadata)

    expect(store.get(sessionMetaMapAtom).get('branch1')?.messageCount).toBe(400)
    expect(store.get(sessionAtomFamily('branch1'))?.messages).toEqual([])
    // Not loaded: opening it fetches the transcript, nothing before
    expect(store.get(loadedSessionsAtom).has('branch1')).toBe(false)
  })

  it('leaves creation metadata with an unknown message count unloaded', async () => {
    const store = createStore()
    seed(store, [])
    const { fetchMetadata, calls } = fetcher(session({ id: 'branch-unknown' }))
    await addCreatedSessionFromMetadata(store, 'branch-unknown', fetchMetadata)
    expect(calls).toEqual(['branch-unknown'])
    expect(store.get(sessionMetaMapAtom).has('branch-unknown')).toBe(true)
    expect(store.get(loadedSessionsAtom).has('branch-unknown')).toBe(false)
  })

  it('keeps stream events that reached an empty new session before the metadata arrived', async () => {
    const store = createStore()
    seed(store, [session({ id: 'new2', isProcessing: true, messages: [msg('early')] })])
    const { fetchMetadata } = fetcher(session({ id: 'new2', messageCount: 0, isProcessing: true }))

    await addCreatedSessionFromMetadata(store, 'new2', fetchMetadata)

    expect(store.get(sessionAtomFamily('new2'))?.messages.map(m => m.id)).toEqual(['early'])
    expect(store.get(loadedSessionsAtom).has('new2')).toBe(true)
  })

  it('never marks a redacted private session loaded', async () => {
    const store = createStore()
    seed(store, [])
    store.set(privateUnlockedWorkspacesAtom, new Set())
    const { fetchMetadata } = fetcher(session({ id: 'p1', isPrivate: true, privateLocked: true, messageCount: 0 }))

    await addCreatedSessionFromMetadata(store, 'p1', fetchMetadata)

    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
  })

  it('returns null for an unknown session and adds nothing', async () => {
    const store = createStore()
    seed(store, [])
    expect(await addCreatedSessionFromMetadata(store, 'gone', fetcher(null).fetchMetadata)).toBeNull()
    expect(store.get(sessionMetaMapAtom).size).toBe(0)
  })
})

describe('browser foreground sync', () => {
  function harness(local: Session, remote: Session) {
    const store = createStore()
    seed(store, [local], ['s1'])
    store.set(panelStackAtom, [panel('a', routes.view.allSessions('s1'))])
    const reads: string[] = []
    const refreshes: string[] = []
    let visible = true
    const sync = createVisibleSessionSync(store, {
      metadata: async id => { reads.push(id); return remote },
      refresh: async (id, valid) => { if (valid()) refreshes.push(id) },
      visible: () => visible,
    })
    return { store, sync, reads, refreshes, hide: () => { visible = false } }
  }

  it('detects a lost completion and coalesces overlapping probes', async () => {
    const h = harness(session({ isProcessing: true }), session({ isProcessing: false }))
    await Promise.all([h.sync(false), h.sync(true)])
    expect(h.reads).toEqual(['s1'])
    expect(h.refreshes).toEqual(['s1'])
  })

  it('checks an idle tab on resume for a turn submitted elsewhere', async () => {
    const h = harness(session(), session({ isProcessing: true }))
    await h.sync(false)
    expect(h.reads).toEqual([])
    await h.sync(true)
    expect(h.refreshes).toEqual(['s1'])
  })

  it('repairs a missed prompt while both clients report processing', async () => {
    const h = harness(session({ isProcessing: true }), session({ isProcessing: true, messageCount: 2 }))
    await h.sync(false)
    expect(h.refreshes).toEqual(['s1'])
  })

  it('does not replace newer messages or reload an unopened, hidden or locked chat', async () => {
    const h = harness(session({ isProcessing: true }), session())
    const request = h.sync(true)
    h.store.set(sessionAtomFamily('s1'), session({ messages: [msg('live')] }))
    await request
    expect(h.refreshes).toEqual([])
    h.store.set(loadedSessionsAtom, new Set())
    await h.sync(true)
    h.hide()
    await h.sync(true)
    expect(h.reads).toEqual(['s1'])
    const locked = harness(session({ isPrivate: true }), session())
    await locked.sync(true)
    expect(locked.reads).toEqual([])
  })
})
