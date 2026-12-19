/**
 * The Private push filter (#14): what a locked and an unlocked connection receive for each event of
 * a private session, over an injected unlock store and session lookup.
 */
import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS, type BrowserInstanceInfo, type SessionEvent } from '@craft-agent/shared/protocol'
import {
  LOCKED_BROWSER_BLANK, LOCKED_BROWSER_KEEP, PRIVATE_UNLOCK_TTL_MS, PrivateUnlockStore, redactBrowserPaneInfo,
  type PrivateSessionRef,
} from './private-access'
import { createPrivatePushFilter, lockedSessionEvent } from './private-events'

const SECRET = /SECRET/

function harness() {
  let now = 1_000_000
  const store = new PrivateUnlockStore(() => now)
  const sessions = new Map<string, PrivateSessionRef>([
    ['priv', { isPrivate: true, workspaceId: 'ws' }],
    ['pub', { isPrivate: false, workspaceId: 'ws' }],
  ])
  const filter = createPrivatePushFilter(id => sessions.get(id) ?? null, store)
  store.unlock('unlocked', 'ws')
  const event = (e: SessionEvent, clientId: string) => filter(RPC_CHANNELS.sessions.EVENT, [e], clientId)
  return { store, sessions, filter, event, advance: (ms: number) => { now += ms } }
}

const userMessage = (sessionId: string): SessionEvent => ({
  type: 'user_message', sessionId, status: 'accepted',
  message: { id: 'm1', role: 'user', content: 'SECRET question', timestamp: 1 } as never,
})

/** Every content-bearing event type a running private session emits. */
const CONTENT_EVENTS = (sessionId: string): SessionEvent[] => [
  userMessage(sessionId),
  { type: 'text_delta', sessionId, delta: 'SECRET delta', turnId: 't' },
  { type: 'text_complete', sessionId, text: 'SECRET answer' },
  { type: 'title_generated', sessionId, title: 'SECRET title' },
  { type: 'name_changed', sessionId, name: 'SECRET name' },
  { type: 'tool_start', sessionId, toolName: 'Bash', toolUseId: 'u', toolInput: { command: 'cat SECRET' } },
  { type: 'tool_result', sessionId, toolUseId: 'u', toolName: 'Bash', result: 'SECRET output' },
  { type: 'error', sessionId, error: 'SECRET failed' },
  { type: 'status', sessionId, message: 'SECRET status' },
  { type: 'info', sessionId, message: 'SECRET info' },
  { type: 'plan_submitted', sessionId, message: { id: 'p', role: 'plan', content: 'SECRET plan', timestamp: 1 } as never },
  { type: 'interrupted', sessionId, queuedMessages: ['SECRET queued'] },
  { type: 'permission_request', sessionId, request: { requestId: 'r', toolName: 'Bash', description: 'SECRET' } as never },
  { type: 'task_completed', sessionId, taskId: 't', status: 'completed', summary: 'SECRET summary' },
  { type: 'working_directory_changed', sessionId, workingDirectory: '/home/SECRET' },
  { type: 'labels_changed', sessionId, labels: ['SECRET'] },
  { type: 'session_shared', sessionId, sharedUrl: 'https://SECRET' },
  { type: 'usage_update', sessionId, tokenUsage: { inputTokens: 1, contextWindow: 2 } as never },
]

describe('createPrivatePushFilter: sessions:event', () => {
  it('passes every event of a private session unchanged to an unlocked connection', () => {
    const { event, filter } = harness()
    for (const e of CONTENT_EVENTS('priv')) {
      const args = [e]
      expect(filter(RPC_CHANNELS.sessions.EVENT, args, 'unlocked')).toBe(args)
    }
    expect(event({ type: 'session_deleted', sessionId: 'priv' }, 'unlocked')).toEqual([{ type: 'session_deleted', sessionId: 'priv' }])
  })

  it('drops every content-bearing event of a private session for a locked connection', () => {
    const { event } = harness()
    for (const e of CONTENT_EVENTS('priv')) {
      expect({ type: e.type, out: event(e, 'locked') }).toEqual({ type: e.type, out: null })
    }
  })

  it('passes a non-private session\'s events unchanged (same array) to every connection', () => {
    const { filter } = harness()
    for (const e of CONTENT_EVENTS('pub')) {
      const args = [e]
      expect(filter(RPC_CHANNELS.sessions.EVENT, args, 'locked')).toBe(args)
      expect(filter(RPC_CHANNELS.sessions.EVENT, args, 'unlocked')).toBe(args)
    }
  })

  it('keeps only isPrivate of a metadata change for a locked connection, and drops changes without it', () => {
    const { event } = harness()
    expect(event({ type: 'session_metadata_changed', sessionId: 'priv', changes: { isPrivate: true, model: 'SECRET-model', taskSlug: 'SECRET' } }, 'locked'))
      .toEqual([{ type: 'session_metadata_changed', sessionId: 'priv', changes: { isPrivate: true } }])
    expect(event({ type: 'session_metadata_changed', sessionId: 'priv', changes: { model: 'SECRET-model' } }, 'locked')).toBeNull()
  })

  it('sends lifecycle events stripped to non-content fields', () => {
    const { event } = harness()
    for (const type of ['session_created', 'session_deleted', 'session_archived', 'session_unarchived'] as const) {
      expect(event({ type, sessionId: 'priv' }, 'locked')).toEqual([{ type, sessionId: 'priv' }])
    }
    expect(event({ type: 'complete', sessionId: 'priv', hasUnread: true, tokenUsage: { inputTokens: 9 } as never, backgroundTasksAlive: true }, 'locked'))
      .toEqual([{ type: 'complete', sessionId: 'priv', hasUnread: true }])
  })

  it('stops content once the unlock expires (no sliding from pushes)', () => {
    const { event, advance } = harness()
    const delta: SessionEvent = { type: 'text_delta', sessionId: 'priv', delta: 'SECRET' }
    expect(event(delta, 'unlocked')).toEqual([delta])
    advance(PRIVATE_UNLOCK_TTL_MS - 1)
    expect(event(delta, 'unlocked')).toEqual([delta])
    // The pushes above didn't slide the TTL
    advance(1)
    expect(event(delta, 'unlocked')).toBeNull()
  })

  it('filters by the session\'s workspace: an unlock for another workspace doesn\'t count', () => {
    const { event, store } = harness()
    store.unlock('other-ws-only', 'ws-2')
    expect(event(userMessage('priv'), 'other-ws-only')).toBeNull()
  })

  it('treats a session that moved out of Private as public from then on', () => {
    const { event, sessions } = harness()
    sessions.set('priv', { isPrivate: false, workspaceId: 'ws' })
    const moved: SessionEvent = { type: 'session_metadata_changed', sessionId: 'priv', changes: { isPrivate: false } }
    expect(event(moved, 'locked')).toEqual([moved])
  })

  it('passes events of unknown sessions and events without a sessionId', () => {
    const { filter } = harness()
    const args = [{ type: 'text_delta', sessionId: 'nope', delta: 'x' }]
    expect(filter(RPC_CHANNELS.sessions.EVENT, args, 'locked')).toBe(args)
    const empty: unknown[] = []
    expect(filter(RPC_CHANNELS.sessions.EVENT, empty, 'locked')).toBe(empty)
  })
})

describe('createPrivatePushFilter: other channels', () => {
  it('drops filesChanged, prWatch:changed and tasks:generated of a private session for a locked connection only', () => {
    const { filter } = harness()
    const cases: Array<[string, unknown[]]> = [
      [RPC_CHANNELS.sessions.FILES_CHANGED, ['priv']],
      [RPC_CHANNELS.prWatch.CHANGED, ['priv', { kind: 'prs', prs: [{ title: 'SECRET' }] }]],
      [RPC_CHANNELS.tasks.GENERATED, ['ws', { orchestratorSessionId: 'priv', yaml: 'SECRET' }]],
    ]
    for (const [channel, args] of cases) {
      expect(filter(channel, args, 'locked')).toBeNull()
      expect(filter(channel, args, 'unlocked')).toBe(args)
    }
    const pub: unknown[] = ['pub', { kind: 'prs' }]
    expect(filter(RPC_CHANNELS.prWatch.CHANGED, pub, 'locked')).toBe(pub)
  })

  it('sends a private session\'s browser pane without its page to a locked connection', () => {
    const { filter } = harness()
    const info = { id: 'b', url: 'https://SECRET', title: 'SECRET', favicon: 'data:SECRET', themeColor: '#fff', boundSessionId: 'priv', ownerSessionId: 'priv', ownerType: 'session', isLoading: false }
    const out = filter(RPC_CHANNELS.browserPane.STATE_CHANGED, [info], 'locked')
    expect(JSON.stringify(out)).not.toMatch(SECRET)
    expect(out?.[0]).toMatchObject({ id: 'b', url: 'about:blank', title: '', favicon: null, boundSessionId: 'priv' })
    const args = [info]
    expect(filter(RPC_CHANNELS.browserPane.STATE_CHANGED, args, 'unlocked')).toBe(args)
  })

  it('leaves unrelated channels alone', () => {
    const { filter } = harness()
    const args = [{ totalUnreadSessions: 1 }]
    expect(filter(RPC_CHANNELS.sessions.UNREAD_SUMMARY_CHANGED, args, 'locked')).toBe(args)
  })

  it('sends only a safe invalidation for mirrored panes, even to a locally unlocked connection', () => {
    const { filter } = harness()
    const remote = `remote:${'a'.repeat(64)}:priv`
    const info = { id: 'pane', workspaceId: 'ws', boundSessionId: remote, ownerSessionId: 'pub',
      title: 'SECRET', url: 'https://SECRET', favicon: 'data:SECRET', themeColor: '#fff', additionalField: 'SECRET' }
    for (const clientId of ['locked', 'unlocked']) {
      const out = filter(RPC_CHANNELS.browserPane.STATE_CHANGED, [info], clientId)
      expect(JSON.stringify(out)).not.toMatch(SECRET)
      expect(out?.[0]).toMatchObject({ id: 'pane', boundSessionId: remote, themeColor: null })
    }
  })
})

describe('lockedSessionEvent', () => {
  it('drops event types it doesn\'t know (allowlist)', () => {
    expect(lockedSessionEvent({ type: 'some_future_event', sessionId: 'priv', text: 'SECRET' } as never)).toBeNull()
  })
})

/**
 * Every key of `BrowserInstanceInfo`, set to something worth hiding. The `Required<...>` annotation
 * makes this fail to compile when a key is added to the interface, so the new key lands in the
 * fixture (and in the checks below) instead of being forgotten.
 */
const FULL_BROWSER_INFO: Required<BrowserInstanceInfo> = {
  id: 'pane', url: 'https://SECRET', title: 'SECRET', favicon: 'data:SECRET', isLoading: true,
  canGoBack: true, canGoForward: true, boundSessionId: 'priv', ownerType: 'session', ownerSessionId: 'priv',
  isVisible: true, agentControlActive: true, themeColor: '#SECRET', workspaceId: 'ws',
}

describe('locked browser-pane info is built from an allowlist (#51)', () => {
  const classified = new Set<string>([...LOCKED_BROWSER_KEEP, ...Object.keys(LOCKED_BROWSER_BLANK)])

  it('classifies every BrowserInstanceInfo key as kept or blanked, and never both', () => {
    expect([...classified].sort()).toEqual(Object.keys(FULL_BROWSER_INFO).sort())
    expect(LOCKED_BROWSER_KEEP.filter(key => key in LOCKED_BROWSER_BLANK)).toEqual([])
  })

  it('outputs only kept fields (as they were) and blanked fields (at their locked value)', () => {
    const out = redactBrowserPaneInfo(FULL_BROWSER_INFO)
    expect(Object.keys(out).sort()).toEqual(Object.keys(FULL_BROWSER_INFO).sort())
    for (const key of LOCKED_BROWSER_KEEP) expect(out[key]).toEqual(FULL_BROWSER_INFO[key])
    for (const [key, value] of Object.entries(LOCKED_BROWSER_BLANK)) expect((out as unknown as Record<string, unknown>)[key]).toEqual(value)
    expect(JSON.stringify(out)).not.toMatch(SECRET)
  })

  it('drops a field that is not on the keep-list, so a key added later is hidden by default', () => {
    const future = { ...FULL_BROWSER_INFO, lastNavigationError: 'SECRET', pageText: 'SECRET', downloads: ['SECRET'] }
    const out = redactBrowserPaneInfo(future as BrowserInstanceInfo)
    expect(Object.keys(out).filter(key => !classified.has(key))).toEqual([])
    expect(JSON.stringify(out)).not.toMatch(SECRET)
  })

  it('does not invent an optional field the pane did not have', () => {
    const { workspaceId: _omit, ...withoutWorkspace } = FULL_BROWSER_INFO
    expect('workspaceId' in redactBrowserPaneInfo(withoutWorkspace)).toBe(false)
  })

  it('is what a locked connection receives on the push channel, extra fields included', () => {
    const { filter } = harness()
    const info = { ...FULL_BROWSER_INFO, lastNavigationError: 'SECRET' }
    const out = filter(RPC_CHANNELS.browserPane.STATE_CHANGED, [info], 'locked')
    expect(out).toEqual([redactBrowserPaneInfo(info)])
    expect(Object.keys(out?.[0] ?? {}).filter(key => !classified.has(key))).toEqual([])
    expect(JSON.stringify(out)).not.toMatch(SECRET)
  })
})
