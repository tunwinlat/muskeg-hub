import { afterEach, describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import type { Message, Session } from '../../../shared/types'
import {
  acceptPrivateUnlockAtom,
  isPrivateLockedError,
  isRedactedPrivateSession,
  mergePrivateSessionContent,
  panelsShowPrivate,
  privateListVisibleAtom,
  privateMetadataRevocationVersionAtom,
  privateUnlockGenerationsAtom,
  pendingPrivateLocksAtom,
  revokePrivateUnlocksFromMetadataAtom,
  setPrivateUnlockAttemptAtom,
  privateUnlockedWorkspacesAtom,
  redactPrivateSession,
  relockedWorkspaces,
  routeShowsPrivate,
  withoutWorkspaces,
} from '../private-sessions'
import { panelStackAtom, type PanelStackEntry } from '../panel-stack'
import { routes, type ViewRoute } from '../../../shared/routes'
import {
  ensureSessionMessagesLoadedAtom,
  captureRecoverySessionRequest,
  forceSessionMessagesReloadAtom,
  extractSessionMeta,
  loadedSessionsAtom,
  markSessionPrivateLockedAtom,
  redactLockedPrivateSessionsAtom,
  refreshPrivateSessionsAfterUnlockAtom,
  refreshSessionsMetadataAtom,
  sessionAtomFamily,
  sessionMetaMapAtom,
  windowWorkspaceIdAtom,
  reconnectGenerationAtom,
  isSessionMessagesLoading,
  revokePrivateMetadataAndEvictAtom,
  protectConcurrentPrivateMetadata,
  applyProjectMapMetadataAtom,
} from '../sessions'
import { getSessionPreviewText, getSessionTitle } from '../../utils/session'
import { recoverReconnectSessions } from '../../lib/reconnect-recovery'
import i18next from 'i18next'
import en from '../../../../../../packages/shared/src/i18n/locales/en.json'

const WS = 'ws-1'

function msg(id: string): Message {
  return { id, role: 'user', content: `content:${id}`, timestamp: 1 }
}

function makeSession(overrides: Partial<Session> & { privateLocked?: boolean } = {}): Session {
  return {
    id: 'p1',
    workspaceId: WS,
    messages: [],
    permissionMode: 'ask',
    supportsBranching: true,
    ...overrides,
  } as Session
}

/** What a locked connection receives for a private session */
function redacted(id: string, overrides: Partial<Session> = {}): Session {
  return makeSession({ id, isPrivate: true, privateLocked: true, ...overrides })
}

function seed(store: ReturnType<typeof createStore>, sessions: Session[], loaded: string[] = []) {
  const map = new Map()
  for (const s of sessions) {
    store.set(sessionAtomFamily(s.id), s)
    map.set(s.id, extractSessionMeta(s))
  }
  store.set(sessionMetaMapAtom, map)
  store.set(loadedSessionsAtom, new Set(loaded))
}

describe('reconnect transcript authority', () => {
  it('accepts a still-public reply across a PIN grant but refuses Private content and errors', () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ id: 'public', isPrivate: false })])
    const request = captureRecoverySessionRequest(store.get, 'public')
    store.set(acceptPrivateUnlockAtom, WS, 'grant')
    expect(request.valid()).toBe(true)
    expect(request.privateValid()).toBe(false)
    expect(request.permitsPrivate()).toBe(false)
    seed(store, [makeSession({ id: 'public', isPrivate: true })])
    expect(request.valid()).toBe(false)
    expect(request.permitsPrivate()).toBe(false)
  })

  it('rejects Private replies and errors after grant changes', () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    store.set(acceptPrivateUnlockAtom, WS, 'first')
    seed(store, [makeSession({ id: 'private', isPrivate: true })])
    const request = captureRecoverySessionRequest(store.get, 'private')
    expect(request.permitsPrivate()).toBe(true)
    store.set(acceptPrivateUnlockAtom, WS, 'second')
    expect(request.valid()).toBe(false)
    expect(request.privateValid()).toBe(false)
    expect(request.permitsPrivate()).toBe(false)
  })

  it('rejects public replies after workspace ABA or another reconnect', () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ id: 'public', isPrivate: false })])
    const workspaceRequest = captureRecoverySessionRequest(store.get, 'public')
    store.set(windowWorkspaceIdAtom, 'other')
    store.set(windowWorkspaceIdAtom, WS)
    expect(workspaceRequest.valid()).toBe(false)
    const reconnectRequest = captureRecoverySessionRequest(store.get, 'public')
    store.set(reconnectGenerationAtom, n => n + 1)
    expect(reconnectRequest.valid()).toBe(false)
  })
})

describe('private session helpers', () => {
  it('reconciles redacted metadata per workspace without issuing a server lock', () => {
    const store = createStore()
    store.set(acceptPrivateUnlockAtom, 'a', 'old')
    store.set(acceptPrivateUnlockAtom, 'b') // legacy grant without an id
    const unlockedBefore = store.get(privateUnlockedWorkspacesAtom)
    const generationsBefore = store.get(privateUnlockGenerationsAtom)
    const attempt = {}
    store.set(setPrivateUnlockAttemptAtom, attempt, true)
    store.set(acceptPrivateUnlockAtom, 'a', 'new')
    store.set(revokePrivateUnlocksFromMetadataAtom, { workspaceIds: ['a', 'b'], unlockedBefore, generationsBefore })
    expect([...store.get(privateUnlockedWorkspacesAtom)]).toEqual(['a'])
    expect(store.get(pendingPrivateLocksAtom).size).toBe(0)
    expect(store.get(privateMetadataRevocationVersionAtom)).toBe(1)
    // A successful in-flight PIN still publishes a new grant; failure leaves it locked.
    store.set(acceptPrivateUnlockAtom, 'b')
    store.set(setPrivateUnlockAttemptAtom, attempt, false)
    expect([...store.get(privateUnlockedWorkspacesAtom)]).toEqual(['a', 'b'])
  })

  it('does not revoke a workspace that became unlocked after the request', () => {
    const store = createStore()
    const unlockedBefore = store.get(privateUnlockedWorkspacesAtom)
    const generationsBefore = store.get(privateUnlockGenerationsAtom)
    store.set(acceptPrivateUnlockAtom, 'a')
    store.set(revokePrivateUnlocksFromMetadataAtom, { workspaceIds: ['a'], unlockedBefore, generationsBefore })
    expect(store.get(privateUnlockedWorkspacesAtom).has('a')).toBe(true)
  })

  it('recovers another workspace while a PIN attempt remains pending', async () => {
    const store = createStore()
    store.set(acceptPrivateUnlockAtom, 'a')
    store.set(acceptPrivateUnlockAtom, 'b')
    store.set(setPrivateUnlockAttemptAtom, {}, true)
    const unlockedBefore = store.get(privateUnlockedWorkspacesAtom)
    const generationsBefore = store.get(privateUnlockGenerationsAtom)
    const calls: string[] = []
    await recoverReconnectSessions({
      stale: true,
      selected: 'public',
      prepare: async () => {
        calls.push('metadata')
        store.set(revokePrivateUnlocksFromMetadataAtom, { workspaceIds: ['a'], unlockedBefore, generationsBefore })
        return ['public']
      },
      refresh: async id => { calls.push(id); return 'refreshed' },
    })
    expect(calls).toEqual(['metadata', 'public'])
    expect([...store.get(privateUnlockedWorkspacesAtom)]).toEqual(['b'])
  })
  it('isPrivateLockedError branches on .code and falls back to the message token', () => {
    expect(isPrivateLockedError(Object.assign(new Error('x'), { code: 'PRIVATE_LOCKED' }))).toBe(true)
    // What the Electron contextBridge leaves of it
    expect(isPrivateLockedError(new Error("Error invoking remote method 'x': PRIVATE_LOCKED: Private sessions are locked"))).toBe(true)
    expect(isPrivateLockedError(Object.assign(new Error('x'), { code: 'HANDLER_ERROR' }))).toBe(false)
    expect(isPrivateLockedError(new Error('NOT_PRIVATE_LOCKED_REALLY'))).toBe(false)
    expect(isPrivateLockedError(null)).toBe(false)
    expect(isPrivateLockedError('PRIVATE_LOCKED')).toBe(true)
  })

  it('withoutWorkspaces / relockedWorkspaces', () => {
    const set = new Set(['a', 'b'])
    expect(withoutWorkspaces(set, ['c', undefined])).toBe(set)
    expect([...withoutWorkspaces(set, ['a'])]).toEqual(['b'])
    expect(relockedWorkspaces(new Set(['a', 'b']), new Set(['b']))).toEqual(['a'])
    expect(relockedWorkspaces(new Set(), new Set(['a']))).toEqual([])
  })

  it('a redacted copy never replaces a real name; a real copy always wins', () => {
    const existing = { isPrivate: true, name: 'Tax return', preview: 'my SSN' }
    const merged = mergePrivateSessionContent({ isPrivate: true, privateLocked: true } as never, existing)
    expect(merged).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    const real = mergePrivateSessionContent({ isPrivate: true, name: 'Renamed' }, existing)
    expect(real.name).toBe('Renamed')
  })

  it('redactPrivateSession drops name and preview of private sessions only', () => {
    const out = redactPrivateSession({ isPrivate: true, name: 'n', preview: 'p' })
    expect(out.name).toBeUndefined()
    expect(out.preview).toBeUndefined()
    expect(isRedactedPrivateSession(out)).toBe(true)
    const regular = { isPrivate: false, name: 'n' }
    expect(redactPrivateSession(regular)).toBe(regular)
  })

  it('a redacted session is titled "Private session" with no preview', () => {
    // i18next isn't initialised in unit tests; compare with what the key resolves to there
    const placeholder = i18next.t('session.privateTitle', 'Private session')
    expect((en as Record<string, string>)['session.privateTitle']).toBe('Private session')
    const meta = extractSessionMeta(redacted('p1', { messages: [msg('m1')] }))
    expect(getSessionTitle(meta)).toBe(placeholder)
    // Even a stale name or loaded messages don't show once the session is marked redacted
    const stale = { ...meta, name: 'Tax return', preview: 'my SSN' }
    expect(getSessionTitle(stale)).toBe(placeholder)
    expect(getSessionTitle(stale)).not.toBe('Tax return')
    expect(getSessionPreviewText(stale)).toBeNull()
    // An ordinary private session in the unlocked list keeps its own title
    expect(getSessionTitle(makeSession({ isPrivate: true, name: 'Plans' }))).toBe('Plans')
  })
})

describe('private sessions and the server-side lock (#14)', () => {
  const originalWindow = globalThis.window
  afterEach(() => {
    if (originalWindow) globalThis.window = originalWindow
    else {
      // @ts-expect-error test cleanup for window shim
      delete globalThis.window
    }
  })

  it('preserves a public load across a PIN grant in another pane', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ id: 'public' })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'public')
    store.set(acceptPrivateUnlockAtom, WS)
    resolve(makeSession({ id: 'public', messages: [msg('public')] }))
    expect((await loading)?.messages).toEqual([msg('public')])
    expect(store.get(loadedSessionsAtom).has('public')).toBe(true)
  })

  it('ignores an old Private refusal for public metadata after a newer PIN grant', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ id: 'public' })])
    let reject!: (reason: Error) => void
    const response = new Promise<Session>((_, r) => { reject = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'public')
    store.set(acceptPrivateUnlockAtom, WS)
    reject(new Error('PRIVATE_LOCKED: Private sessions are locked'))
    expect(await loading).toBeNull()
    expect(store.get(privateUnlockedWorkspacesAtom).has(WS)).toBe(true)
    expect(store.get(sessionMetaMapAtom).get('public')?.isPrivate).not.toBe(true)
  })

  it('refuses a public request whose reply became Private', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ id: 'public' })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'public')
    store.set(acceptPrivateUnlockAtom, WS)
    resolve(makeSession({ id: 'public', isPrivate: true, messages: [msg('secret')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('public'))?.messages).toEqual([])
  })

  it('refuses an old public reply after metadata classifies the session Private', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ id: 'public' })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'public')
    const metadata = new Map(store.get(sessionMetaMapAtom))
    metadata.set('public', { ...metadata.get('public')!, isPrivate: true })
    store.set(sessionMetaMapAtom, metadata)
    store.set(acceptPrivateUnlockAtom, WS)
    resolve(makeSession({ id: 'public', messages: [msg('old')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('public'))?.messages).toEqual([])
  })

  it('discards a delayed transcript after a relock', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    store.set(acceptPrivateUnlockAtom, WS)
    seed(store, [makeSession({ isPrivate: true })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    store.set(privateUnlockedWorkspacesAtom, new Set())
    resolve(makeSession({ isPrivate: true, name: 'secret', messages: [msg('secret')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
  })

  it('discards an old Private transcript after lock and unlock ABA', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    store.set(acceptPrivateUnlockAtom, WS)
    seed(store, [makeSession({ isPrivate: true })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    store.set(privateUnlockedWorkspacesAtom, new Set())
    store.set(acceptPrivateUnlockAtom, WS)
    resolve(makeSession({ isPrivate: true, name: 'old', messages: [msg('old')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(sessionAtomFamily('p1'))?.name).toBeUndefined()
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
    expect(store.get(pendingPrivateLocksAtom).size).toBe(0)
  })

  it('discards a transcript overtaken by server-observed revocation', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    store.set(acceptPrivateUnlockAtom, WS)
    seed(store, [makeSession({ isPrivate: true })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    store.set(revokePrivateMetadataAndEvictAtom, { workspaceIds: [WS], unlockedBefore: store.get(privateUnlockedWorkspacesAtom), generationsBefore: store.get(privateUnlockGenerationsAtom) })
    resolve(makeSession({ isPrivate: true, name: 'old', messages: [msg('old')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
  })

  it('ignores an old refusal after a newer PIN succeeds', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [redacted('p1')])
    let reject!: (reason: Error) => void
    const response = new Promise<Session>((_, r) => { reject = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    store.set(acceptPrivateUnlockAtom, WS)
    reject(new Error('PRIVATE_LOCKED'))
    expect(await loading).toBeNull()
    expect(store.get(privateUnlockedWorkspacesAtom).has(WS)).toBe(true)
    expect(store.get(pendingPrivateLocksAtom).size).toBe(0)
  })

  it('invalidates pending replies after workspace ABA', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ name: 'current' })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    store.set(windowWorkspaceIdAtom, 'other')
    store.set(windowWorkspaceIdAtom, WS)
    resolve(makeSession({ messages: [msg('old')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(sessionMetaMapAtom).get('p1')?.name).toBe('current')
    expect([...store.get(sessionMetaMapAtom).keys()]).toEqual(['p1'])
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
  })

  it('does not insert a delayed transcript into a different workspace', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession()])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    store.set(windowWorkspaceIdAtom, 'other')
    seed(store, [makeSession({ id: 'other-session', workspaceId: 'other' })])
    store.set(sessionAtomFamily('p1'), null)
    resolve(makeSession({ messages: [msg('old')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionMetaMapAtom).has('p1')).toBe(false)
    expect(store.get(sessionAtomFamily('p1'))).toBeNull()
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
  })

  it('does not let stale cleanup remove a newer in-flight load', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession()])
    let firstResolve!: (value: Session) => void
    let secondResolve!: (value: Session) => void
    const first = new Promise<Session>(r => { firstResolve = r })
    const second = new Promise<Session>(r => { secondResolve = r })
    let reads = 0
    globalThis.window = { electronAPI: { getSessionMessages: () => ++reads === 1 ? first : second } } as unknown as typeof window
    const old = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    const fresh = store.set(forceSessionMessagesReloadAtom, 'p1')
    firstResolve(makeSession({ messages: [msg('old')] }))
    expect(await old).toBeNull()
    const shared = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    expect(reads).toBe(2)
    secondResolve(makeSession({ messages: [msg('new')] }))
    expect((await fresh)?.messages[0]?.id).toBe('new')
    expect((await shared)?.messages[0]?.id).toBe('new')
  })

  it('discards a forced recovery response after selection changes', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession({ name: 'current' })])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    let selected = 'p1'
    const loading = store.set(forceSessionMessagesReloadAtom, 'p1', () => selected === 'p1')
    selected = 'other'
    resolve(makeSession({ name: 'old', messages: [msg('old')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(sessionMetaMapAtom).get('p1')?.name).toBe('current')
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
  })

  it('discards a pending reply when a newer reconnect occurs', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession()])
    let resolve!: (value: Session) => void
    const response = new Promise<Session>(r => { resolve = r })
    globalThis.window = { electronAPI: { getSessionMessages: () => response } } as unknown as typeof window
    const loading = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    expect(isSessionMessagesLoading('p1')).toBe(true)
    store.set(reconnectGenerationAtom, n => n + 1)
    resolve(makeSession({ messages: [msg('old')] }))
    expect(await loading).toBeNull()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
  })

  it('can restart a pending selected load after a replay reconnect', async () => {
    const store = createStore()
    store.set(windowWorkspaceIdAtom, WS)
    seed(store, [makeSession()])
    let resolve!: (value: Session) => void
    const oldResponse = new Promise<Session>(r => { resolve = r })
    let reads = 0
    globalThis.window = { electronAPI: { getSessionMessages: () => ++reads === 1 ? oldResponse : Promise.resolve(makeSession({ messages: [msg('new')] })) } } as unknown as typeof window
    const old = store.set(ensureSessionMessagesLoadedAtom, 'p1')
    expect(isSessionMessagesLoading('p1')).toBe(true)
    store.set(reconnectGenerationAtom, n => n + 1)
    const fresh = await store.set(ensureSessionMessagesLoadedAtom, 'p1')
    resolve(makeSession({ messages: [msg('old')] }))
    expect(await old).toBeNull()
    expect(fresh?.messages[0]?.id).toBe('new')
    expect(store.get(sessionAtomFamily('p1'))?.messages[0]?.id).toBe('new')
    expect(reads).toBe(2)
  })

  it('applies Map locked stubs to formerly public loaded rows and ignores obsolete snapshots', () => {
    for (const initiallyUnlocked of [false, true]) for (const newerGrant of [false, true]) {
      const store = createStore()
      if (initiallyUnlocked) store.set(acceptPrivateUnlockAtom, WS)
      seed(store, [makeSession({ isPrivate: false, projectId: 'project', name: 'secret', preview: 'secret', messages: [msg('secret')] }),
        makeSession({ id: 'other', isPrivate: false, projectId: 'project', name: 'public', messages: [msg('public')] })], ['p1', 'other'])
      const before = store.get(sessionMetaMapAtom)
      const unlockedBefore = store.get(privateUnlockedWorkspacesAtom)
      const generationsBefore = store.get(privateUnlockGenerationsAtom)
      if (newerGrant) store.set(acceptPrivateUnlockAtom, WS)
      let cleared = 0
      store.set(applyProjectMapMetadataAtom, { rows: [redacted('p1')], workspaceId: WS, projectId: 'project', before,
        touched: new Set<string>(), unlockedBefore, generationsBefore, clearCaches: () => { cleared++ } })
      expect(store.get(sessionMetaMapAtom).get('p1')?.name).toBe(newerGrant ? 'secret' : undefined)
      expect(store.get(sessionMetaMapAtom).get('p1')?.preview).toBe(newerGrant ? 'secret' : undefined)
      expect(store.get(sessionAtomFamily('p1'))?.name).toBe(newerGrant ? 'secret' : undefined)
      expect(store.get(sessionAtomFamily('p1'))?.preview).toBe(newerGrant ? 'secret' : undefined)
      expect(store.get(sessionAtomFamily('p1'))?.messages.length).toBe(newerGrant ? 1 : 0)
      expect(store.get(loadedSessionsAtom).has('p1')).toBe(newerGrant)
      expect(store.get(sessionAtomFamily('other'))?.messages.length).toBe(1)
      expect(store.get(loadedSessionsAtom).has('other')).toBe(true)
      expect(cleared).toBe(newerGrant ? 0 : 1)
    }
  })

  it('purges an already-private processing transcript when a locked Map stub arrives', () => {
    const store = createStore()
    seed(store, [makeSession({ isPrivate: true, isProcessing: true, projectId: 'project', name: 'secret', messages: [msg('secret')] })], ['p1'])
    let cleared = 0
    store.set(applyProjectMapMetadataAtom, { rows: [redacted('p1')], workspaceId: WS, projectId: 'project',
      before: store.get(sessionMetaMapAtom), touched: new Set<string>(), unlockedBefore: store.get(privateUnlockedWorkspacesAtom),
      generationsBefore: store.get(privateUnlockGenerationsAtom), clearCaches: () => { cleared++ } })
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
    expect(cleared).toBe(1)
  })

  it('evicts the revoked workspace synchronously even if a PIN immediately succeeds', () => {
    const store = createStore()
    store.set(acceptPrivateUnlockAtom, WS)
    seed(store, [makeSession({ isPrivate: true, isProcessing: true, name: 'secret', messages: [msg('secret')] }),
      makeSession({ id: 'other', workspaceId: 'ws-2', isPrivate: true, isProcessing: true, messages: [msg('other')] })], ['p1', 'other'])
    const unlockedBefore = store.get(privateUnlockedWorkspacesAtom)
    const generationsBefore = store.get(privateUnlockGenerationsAtom)
    let cleared = 0
    store.set(revokePrivateMetadataAndEvictAtom, { workspaceIds: [WS], unlockedBefore, generationsBefore, clearCaches: () => { cleared++ } })
    store.set(acceptPrivateUnlockAtom, WS)
    expect(cleared).toBe(1)
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(sessionAtomFamily('p1'))?.name).toBeUndefined()
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
    expect(store.get(sessionAtomFamily('other'))?.messages[0]?.id).toBe('other')
    expect(store.get(loadedSessionsAtom).has('other')).toBe(true)
  })

  it('preserves a changed visible split sibling until its reconnect refresh', () => {
    const store = createStore()
    const focused = makeSession({ id: 'focused', lastMessageAt: 1, messages: [msg('focused-old')] })
    const sibling = makeSession({ id: 'sibling', lastMessageAt: 1, messages: [msg('sibling-old')] })
    const offscreen = makeSession({ id: 'offscreen', lastMessageAt: 1, messages: [msg('offscreen-old')] })
    seed(store, [focused, sibling, offscreen], [focused.id, sibling.id, offscreen.id])
    store.set(refreshSessionsMetadataAtom, {
      sessions: [focused, sibling, offscreen].map(s => ({ ...s, lastMessageAt: 2, messages: [] })),
      loadedSessionIds: store.get(loadedSessionsAtom),
      removeMissing: false,
      staleReconnectVisible: new Set([focused.id, sibling.id]),
    })
    expect(store.get(loadedSessionsAtom)).toEqual(new Set([focused.id, sibling.id]))
    expect(store.get(sessionAtomFamily(sibling.id))?.messages).toEqual(sibling.messages)
    expect(store.get(sessionAtomFamily(offscreen.id))?.messages).toEqual([])
  })

  it('invalidates changed idle background content without fetching until reopened', async () => {
    const store = createStore()
    const old = makeSession({ id: 'p1', lastMessageAt: 1, messages: [msg('old')] })
    seed(store, [old], ['p1'])
    let reads = 0
    globalThis.window = { electronAPI: { getSessionMessages: async () => { reads++; return makeSession({ lastMessageAt: 2, messages: [msg('new')] }) } } } as unknown as typeof window
    store.set(refreshSessionsMetadataAtom, { sessions: [makeSession({ lastMessageAt: 2 })], loadedSessionIds: store.get(loadedSessionsAtom), removeMissing: false, staleReconnectVisible: new Set<string>() })
    expect(reads).toBe(0)
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
    const fresh = await store.set(ensureSessionMessagesLoadedAtom, 'p1')
    expect(reads).toBe(1)
    expect(fresh?.messages[0]?.id).toBe('new')
  })

  it('a redacted refresh does not clobber names while unlocked', () => {
    const store = createStore()
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    seed(store, [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN' })])

    store.set(refreshSessionsMetadataAtom, { sessions: [redacted('p1')], loadedSessionIds: new Set<string>(), removeMissing: false })

    expect(store.get(sessionMetaMapAtom).get('p1')).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect(store.get(sessionMetaMapAtom).get('p1')?.privateLocked).toBeUndefined()
    expect(store.get(sessionAtomFamily('p1'))?.name).toBe('Tax return')
  })

  it('preserves the current row when old redacted metadata arrives after PIN success', () => {
    const store = createStore()
    seed(store, [makeSession({ isPrivate: true, name: 'current' })])
    const before = store.get(privateUnlockGenerationsAtom)
    store.set(acceptPrivateUnlockAtom, WS)
    const sessions = protectConcurrentPrivateMetadata(store.get, [redacted('p1')], before)
    store.set(refreshSessionsMetadataAtom, { sessions, loadedSessionIds: new Set<string>(), removeMissing: true })
    expect(store.get(sessionMetaMapAtom).get('p1')?.name).toBe('current')
    expect(store.get(sessionMetaMapAtom).get('p1')?.privateLocked).toBeUndefined()
  })

  it('does not restore an old full Private row after relock', () => {
    const store = createStore()
    store.set(acceptPrivateUnlockAtom, WS)
    seed(store, [makeSession({ isPrivate: true, name: 'current' })])
    const before = store.get(privateUnlockGenerationsAtom)
    store.set(privateUnlockedWorkspacesAtom, new Set())
    store.set(redactLockedPrivateSessionsAtom)
    const sessions = protectConcurrentPrivateMetadata(store.get, [makeSession({ isPrivate: true, name: 'old secret' })], before)
    store.set(refreshSessionsMetadataAtom, { sessions, loadedSessionIds: new Set<string>(), removeMissing: true })
    expect(store.get(sessionMetaMapAtom).get('p1')?.name).toBeUndefined()
    expect(store.get(sessionMetaMapAtom).get('p1')?.privateLocked).toBe(true)
  })

  it('keeps a newly seen stale row free of locked status and old content after PIN', () => {
    const store = createStore()
    const before = store.get(privateUnlockGenerationsAtom)
    store.set(acceptPrivateUnlockAtom, WS)
    const [row] = protectConcurrentPrivateMetadata(store.get, [makeSession({ isPrivate: true, name: 'old' })], before)
    expect(row?.name).toBeUndefined()
    expect(row?.privateLocked).toBeUndefined()
  })

  it('a real copy arriving while locked is redacted before it is stored', () => {
    const store = createStore()
    seed(store, [redacted('p1')])

    store.set(refreshSessionsMetadataAtom, {
      sessions: [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN' }), makeSession({ id: 'r1', name: 'Regular' })],
      loadedSessionIds: new Set<string>(),
      removeMissing: false,
    })

    const meta = store.get(sessionMetaMapAtom).get('p1')
    expect(meta?.name).toBeUndefined()
    expect(meta?.preview).toBeUndefined()
    expect(meta?.privateLocked).toBe(true)
    expect(store.get(sessionAtomFamily('p1'))?.name).toBeUndefined()
    expect(store.get(sessionMetaMapAtom).get('r1')?.name).toBe('Regular')
  })

  it('relocking drops names, previews and loaded messages of private sessions', () => {
    const store = createStore()
    seed(store, [
      makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN', messages: [msg('m1')] }),
      makeSession({ id: 'p2', isPrivate: true, name: 'Running', isProcessing: true, messages: [msg('m2')] }),
      makeSession({ id: 'r1', name: 'Regular', messages: [msg('m3')] }),
    ], ['p1', 'p2', 'r1'])

    store.set(redactLockedPrivateSessionsAtom)

    const metas = store.get(sessionMetaMapAtom)
    expect(metas.get('p1')).toMatchObject({ privateLocked: true })
    expect(metas.get('p1')?.name).toBeUndefined()
    expect(metas.get('p1')?.preview).toBeUndefined()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
    // Still running: name goes, messages stay (streaming appends to them)
    expect(metas.get('p2')?.name).toBeUndefined()
    expect(store.get(sessionAtomFamily('p2'))?.messages).toHaveLength(1)
    // Regular sessions are untouched
    expect(metas.get('r1')?.name).toBe('Regular')
    expect(store.get(sessionAtomFamily('r1'))?.messages).toHaveLength(1)
    expect(store.get(loadedSessionsAtom).has('r1')).toBe(true)
  })

  it('relocking leaves sessions of a workspace that is still unlocked alone', () => {
    const store = createStore()
    store.set(privateUnlockedWorkspacesAtom, new Set(['ws-2']))
    seed(store, [makeSession({ id: 'p9', workspaceId: 'ws-2', isPrivate: true, name: 'Other' })])
    store.set(redactLockedPrivateSessionsAtom)
    expect(store.get(sessionMetaMapAtom).get('p9')?.name).toBe('Other')
  })

  it('the unlock refresh brings real names back, and only upserts private sessions', async () => {
    const store = createStore()
    seed(store, [redacted('p1'), makeSession({ id: 'r1', name: 'Local edit' })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: {
        getSessions: async () => [
          makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN' }),
          makeSession({ id: 'r1', name: 'Server copy' }),
        ],
      },
    } as unknown as typeof window

    const complete = await store.set(refreshPrivateSessionsAfterUnlockAtom, WS)

    expect(complete).toBe(true)
    expect(store.get(sessionMetaMapAtom).get('p1')).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect(store.get(sessionMetaMapAtom).get('p1')?.privateLocked).toBeUndefined()
    expect(getSessionTitle(store.get(sessionMetaMapAtom).get('p1')!)).toBe('Tax return')
    expect(store.get(sessionMetaMapAtom).get('r1')?.name).toBe('Local edit')
  })

  it('the unlock refresh reports a server that still redacts', async () => {
    const store = createStore()
    seed(store, [redacted('p1')])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = { electronAPI: { getSessions: async () => [redacted('p1')] } } as unknown as typeof window
    expect(await store.set(refreshPrivateSessionsAfterUnlockAtom, WS)).toBe(false)
  })

  it('the unlock refresh is dropped when Private was locked again before it answered', async () => {
    const store = createStore()
    seed(store, [redacted('p1')])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: {
        getSessions: async () => {
          store.set(privateUnlockedWorkspacesAtom, new Set())
          return [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return' })]
        },
      },
    } as unknown as typeof window
    expect(await store.set(refreshPrivateSessionsAfterUnlockAtom, WS)).toBe(false)
    expect(store.get(sessionMetaMapAtom).get('p1')?.name).toBeUndefined()
  })

  it('PRIVATE_LOCKED while opening a session locks its workspace in this window', async () => {
    const store = createStore()
    seed(store, [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return' })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS, 'ws-2']))
    globalThis.window = {
      electronAPI: {
        getSessionMessages: async () => { throw new Error('PRIVATE_LOCKED: Private sessions are locked') },
      },
    } as unknown as typeof window

    await expect(store.set(ensureSessionMessagesLoadedAtom, 'p1')).rejects.toThrow('PRIVATE_LOCKED')
    expect([...store.get(privateUnlockedWorkspacesAtom)]).toEqual(['ws-2'])
  })

  it('other load errors leave the unlock alone', async () => {
    const store = createStore()
    seed(store, [makeSession({ id: 'p1', isPrivate: true })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: { getSessionMessages: async () => { throw new Error('timeout') } },
    } as unknown as typeof window
    await expect(store.set(ensureSessionMessagesLoadedAtom, 'p1')).rejects.toThrow('timeout')
    expect(store.get(privateUnlockedWorkspacesAtom).has(WS)).toBe(true)
  })

  it('markSessionPrivateLockedAtom marks a session the window thought was regular as private', () => {
    const store = createStore()
    seed(store, [makeSession({ id: 's1', name: 'Moved elsewhere' })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    store.set(markSessionPrivateLockedAtom, 's1')
    expect(store.get(sessionMetaMapAtom).get('s1')?.isPrivate).toBe(true)
    expect(store.get(privateUnlockedWorkspacesAtom).size).toBe(0)
  })
})

describe('loading a redacted session once unlocked', () => {
  const originalWindow = globalThis.window
  afterEach(() => {
    if (originalWindow) globalThis.window = originalWindow
    else {
      // @ts-expect-error test cleanup for window shim
      delete globalThis.window
    }
  })

  it('takes the real name and preview from the loaded session', async () => {
    const store = createStore()
    seed(store, [redacted('p1')])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: {
        getSessionMessages: async () => makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN', messages: [msg('m1')] }),
      },
    } as unknown as typeof window

    await store.set(ensureSessionMessagesLoadedAtom, 'p1')

    expect(store.get(sessionAtomFamily('p1'))).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect((store.get(sessionAtomFamily('p1')) as { privateLocked?: boolean } | null)?.privateLocked).toBeUndefined()
    expect(store.get(sessionMetaMapAtom).get('p1')).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect(store.get(sessionMetaMapAtom).get('p1')?.privateLocked).toBeUndefined()
  })
})

describe('Private stays unlocked while any panel shows it (#28)', () => {
  function panel(id: string, route: string): PanelStackEntry {
    return { id, route: route as ViewRoute, proportion: 1, panelType: 'session', laneId: 'main' }
  }

  it('recognises the Private list with and without a session open', () => {
    expect(routeShowsPrivate(routes.view.private())).toBe(true)
    expect(routeShowsPrivate(routes.view.private('s1'))).toBe(true)
    expect(routeShowsPrivate(routes.view.allSessions('s1'))).toBe(false)
    expect(routeShowsPrivate(routes.view.archived())).toBe(false)
    expect(routeShowsPrivate(null)).toBe(false)
  })

  it('is true when an unfocused panel still shows Private', () => {
    expect(panelsShowPrivate([panel('a', routes.view.private('s1')), panel('b', routes.view.allSessions('s2'))])).toBe(true)
    expect(panelsShowPrivate([panel('a', routes.view.allSessions('s1')), panel('b', routes.view.flagged())])).toBe(false)
    expect(panelsShowPrivate([])).toBe(false)
  })

  it('privateListVisibleAtom follows the whole panel stack, not the focused panel', () => {
    const store = createStore()
    store.set(panelStackAtom, [panel('a', routes.view.private('s1'))])
    expect(store.get(privateListVisibleAtom)).toBe(true)
    // A second panel opened from Private on a Private route (Cmd+Shift+Click, New chat in panel)
    store.set(panelStackAtom, [panel('a', routes.view.private('s1')), panel('b', routes.view.private('s2'))])
    expect(store.get(privateListVisibleAtom)).toBe(true)
    // The first panel moves to All Sessions while the second still shows Private
    store.set(panelStackAtom, [panel('a', routes.view.allSessions()), panel('b', routes.view.private('s2'))])
    expect(store.get(privateListVisibleAtom)).toBe(true)
    // The last Private panel closes
    store.set(panelStackAtom, [panel('a', routes.view.allSessions())])
    expect(store.get(privateListVisibleAtom)).toBe(false)
  })
})
