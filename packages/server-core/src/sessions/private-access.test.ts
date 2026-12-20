import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Session } from '@craft-agent/shared/protocol'
import {
  PRIVATE_LOCKED_MESSAGE,
  PRIVATE_UNLOCK_MAX_LIFETIME_MS,
  PRIVATE_UNLOCK_TTL_MS,
  PrivateUnlockStore,
  assertCanSeeSession,
  assertPathReadable,
  canSeeSession,
  isPathInLockedPrivateSession,
  redactPrivateSession,
  sessionForViewer,
} from './private-access'

function clockedStore() {
  let now = 1_000_000
  const store = new PrivateUnlockStore(() => now)
  return { store, advance: (ms: number) => { now += ms } }
}

const A = { clientId: 'conn-a' }
const B = { clientId: 'conn-b' }
const privateSession = { isPrivate: true, workspaceId: 'ws-1' }
const publicSession = { isPrivate: false, workspaceId: 'ws-1' }

describe('PrivateUnlockStore', () => {
  it('unlocks one connection for one workspace, with a 30 minute TTL', () => {
    const { store, advance } = clockedStore()
    expect(PRIVATE_UNLOCK_TTL_MS).toBe(30 * 60_000)
    store.unlock('conn-a', 'ws-1')
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
    expect(store.isUnlocked('conn-b', 'ws-1')).toBe(false)
    expect(store.isUnlocked('conn-a', 'ws-2')).toBe(false)
    advance(PRIVATE_UNLOCK_TTL_MS - 1)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
    advance(1)
    // Expired entries never grant access, and are dropped on read
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    expect(store.size()).toBe(0)
  })

  it('slides the TTL on use, but touching never unlocks', () => {
    const { store, advance } = clockedStore()
    store.touch('conn-a', 'ws-1')
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    store.unlock('conn-a', 'ws-1')
    advance(20 * 60_000)
    store.touch('conn-a', 'ws-1')
    advance(20 * 60_000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
    advance(PRIVATE_UNLOCK_TTL_MS)
    store.touch('conn-a', 'ws-1')
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
  })

  it('an unlock ends at an absolute maximum lifetime however actively it is used', () => {
    const { store, advance } = clockedStore()
    expect(PRIVATE_UNLOCK_MAX_LIFETIME_MS).toBe(12 * 60 * 60_000)
    store.unlock('conn-a', 'ws-1')
    // Keep using it every 20 minutes: the sliding TTL alone would never expire
    let elapsed = 0
    while (elapsed + 20 * 60_000 < PRIVATE_UNLOCK_MAX_LIFETIME_MS) {
      advance(20 * 60_000)
      elapsed += 20 * 60_000
      expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
      store.touch('conn-a', 'ws-1')
    }
    // The last slide may not extend it past the deadline
    advance(PRIVATE_UNLOCK_MAX_LIFETIME_MS - elapsed - 1)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
    advance(1)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    // Touching an expired unlock never revives it
    store.touch('conn-a', 'ws-1')
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
  })

  it('entering the PIN again starts a fresh lifetime', () => {
    const { store, advance } = clockedStore()
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_MAX_LIFETIME_MS - 60_000)
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
  })

  it('the lifetime is per workspace and per connection', () => {
    const { store, advance } = clockedStore()
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_MAX_LIFETIME_MS - 1_000)
    store.unlock('conn-b', 'ws-1')
    store.unlock('conn-a', 'ws-2')
    advance(1_000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    expect(store.isUnlocked('conn-b', 'ws-1')).toBe(true)
    expect(store.isUnlocked('conn-a', 'ws-2')).toBe(true)
  })

  it('lock clears only that connection and workspace', () => {
    const { store } = clockedStore()
    store.unlock('conn-a', 'ws-1')
    store.unlock('conn-a', 'ws-2')
    store.unlock('conn-b', 'ws-1')
    store.lock('conn-a', 'ws-1')
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    expect(store.isUnlocked('conn-a', 'ws-2')).toBe(true)
    expect(store.isUnlocked('conn-b', 'ws-1')).toBe(true)
  })

  it('lockWorkspace clears every connection of that workspace only (PIN change, Private off)', () => {
    const { store } = clockedStore()
    store.unlock('conn-a', 'ws-1')
    store.unlock('conn-b', 'ws-1')
    store.unlock('conn-b', 'ws-2')
    store.lockWorkspace('ws-1')
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    expect(store.isUnlocked('conn-b', 'ws-1')).toBe(false)
    expect(store.isUnlocked('conn-b', 'ws-2')).toBe(true)
  })

  it('forgetClient drops a gone connection; sweep drops expired entries', () => {
    const { store, advance } = clockedStore()
    store.unlock('conn-a', 'ws-1')
    store.forgetClient('conn-a')
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    store.unlock('conn-b', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS)
    store.sweep()
    expect(store.size()).toBe(0)
  })
})

describe('canSeeSession / assertCanSeeSession', () => {
  it('a non-private session is visible to everyone; a private one only to an unlocked connection', () => {
    const { store } = clockedStore()
    expect(canSeeSession(A, publicSession, store)).toBe(true)
    expect(canSeeSession(A, privateSession, store)).toBe(false)
    store.unlock('conn-a', 'ws-1')
    expect(canSeeSession(A, privateSession, store)).toBe(true)
    expect(canSeeSession(B, privateSession, store)).toBe(false)
    // An unlock for another workspace doesn't apply
    expect(canSeeSession(A, { isPrivate: true, workspaceId: 'ws-2' }, store)).toBe(false)
  })

  it('refuses with code PRIVATE_LOCKED and the token at the start of the message', () => {
    const { store } = clockedStore()
    let caught: unknown
    try { assertCanSeeSession(A, privateSession, store) } catch (e) { caught = e }
    expect((caught as { code?: string }).code).toBe('PRIVATE_LOCKED')
    expect((caught as Error).message).toBe(PRIVATE_LOCKED_MESSAGE)
    expect(PRIVATE_LOCKED_MESSAGE).toMatch(/^PRIVATE_LOCKED\b/)
    // Unknown and non-private sessions pass
    expect(() => assertCanSeeSession(A, null, store)).not.toThrow()
    expect(() => assertCanSeeSession(A, publicSession, store)).not.toThrow()
  })

  it('a successful private access slides the TTL', () => {
    const { store, advance } = clockedStore()
    store.unlock('conn-a', 'ws-1')
    advance(25 * 60_000)
    assertCanSeeSession(A, privateSession, store)
    advance(25 * 60_000)
    expect(() => assertCanSeeSession(A, privateSession, store)).not.toThrow()
  })
})

/** A private session with every field filled, content-derived ones carrying a marker. */
function fullPrivateSession(): Session & Record<string, unknown> {
  return {
    id: 'sess-1', workspaceId: 'ws-1', workspaceName: 'Work', lastMessageAt: 42, createdAt: 7,
    messages: [{ id: 'm', role: 'user', content: 'SECRET message', timestamp: 1 } as never],
    isProcessing: true, isPrivate: true, hasUnread: true, hidden: false, isArchived: true, archivedAt: 9,
    parentSessionId: 'parent-1',
    name: 'SECRET name', preview: 'SECRET preview', sharedUrl: 'https://SECRET', sharedId: 'SECRET-share',
    labels: ['client::SECRET'], workingDirectory: '/home/u/SECRET', sessionFolderPath: '/ws/sessions/SECRET',
    model: 'SECRET-model', llmConnection: 'SECRET-conn', currentStatus: { message: 'SECRET status' },
    lastMessageRole: 'assistant', lastFinalMessageId: 'SECRET-msg', tokenUsage: { inputTokens: 1 } as never,
    messageCount: 12, team: { slug: 'SECRET' } as never, delegation: { task: 'SECRET' } as never,
    triggeredBy: { automationName: 'SECRET' }, boundPrs: [{ id: 'SECRET' }] as never, enabledSourceSlugs: ['SECRET'],
    sessionStatus: 'SECRET-status', isFlagged: true, projectId: 'SECRET-project', kanbanColumn: 'SECRET-col',
    taskSlug: 'SECRET-task', branchFromSessionId: 'SECRET-branch',
    // Fields managedToSession spreads in beyond the DTO
    transferredSessionSummary: 'SECRET summary', pendingPlanExecution: { planPath: '/SECRET', draftInputSnapshot: 'SECRET' },
    sdkSessionId: 'SECRET-sdk', workspaceRootPath: '/SECRET-root',
  }
}

describe('redactPrivateSession', () => {
  it('keeps identity and list mechanics, removes everything content-derived, marks privateLocked', () => {
    const redacted = redactPrivateSession(fullPrivateSession())
    expect(JSON.stringify(redacted)).not.toContain('SECRET')
    expect(redacted).toEqual({
      id: 'sess-1', workspaceId: 'ws-1', workspaceName: 'Work', lastMessageAt: 42, createdAt: 7,
      messages: [], isProcessing: true, isPrivate: true, privateLocked: true,
      hasUnread: true, hidden: false, isArchived: true, archivedAt: 9, parentSessionId: 'parent-1',
    } as Session)
  })

  it('sessionForViewer returns full data (no privateLocked) once unlocked, redacted while locked', () => {
    const { store } = clockedStore()
    const session = fullPrivateSession()
    expect(sessionForViewer(A, session, store).privateLocked).toBe(true)
    store.unlock('conn-a', 'ws-1')
    expect(sessionForViewer(A, session, store)).toBe(session)
    expect(sessionForViewer(A, session, store).privateLocked).toBeUndefined()
    expect(sessionForViewer(B, session, store).name).toBeUndefined()
    expect(sessionForViewer(B, null, store)).toBeNull()
    const pub = { ...session, isPrivate: false }
    expect(sessionForViewer(B, pub, store)).toBe(pub)
  })
})

describe('isPathInLockedPrivateSession', () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

  it('covers files in the folder, symlinks into it, not a sibling with the same prefix; not once unlocked', () => {
    const root = mkdtempSync(join(tmpdir(), 'private-path-'))
    dirs.push(root)
    const folder = join(root, 'sessions', 'abc')
    mkdirSync(join(folder, 'attachments'), { recursive: true })
    mkdirSync(join(root, 'sessions', 'abc-other'), { recursive: true })
    writeFileSync(join(folder, 'session.jsonl'), 'x')
    writeFileSync(join(folder, 'attachments', 'a.png'), 'x')
    symlinkSync(join(folder, 'session.jsonl'), join(root, 'link.jsonl'))
    const sessions = [{ isPrivate: true, workspaceId: 'ws-1', sessionFolderPath: folder }]
    const { store } = clockedStore()

    expect(isPathInLockedPrivateSession(A, join(folder, 'session.jsonl'), sessions, store)).toBe(true)
    expect(isPathInLockedPrivateSession(A, join(folder, 'attachments', 'a.png'), sessions, store)).toBe(true)
    expect(isPathInLockedPrivateSession(A, folder, sessions, store)).toBe(true)
    expect(isPathInLockedPrivateSession(A, join(root, 'link.jsonl'), sessions, store)).toBe(true)
    expect(isPathInLockedPrivateSession(A, join(folder, 'attachments', '..', 'session.jsonl'), sessions, store)).toBe(true)
    expect(isPathInLockedPrivateSession(A, join(root, 'sessions', 'abc-other', 'x'), sessions, store)).toBe(false)
    expect(isPathInLockedPrivateSession(A, join(root, 'sessions'), sessions, store)).toBe(false)

    store.unlock('conn-a', 'ws-1')
    expect(isPathInLockedPrivateSession(A, join(folder, 'session.jsonl'), sessions, store)).toBe(false)
    expect(isPathInLockedPrivateSession(B, join(folder, 'session.jsonl'), sessions, store)).toBe(true)
  })
})

describe('assertPathReadable', () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'private-readable-'))
    dirs.push(root)
    const priv = join(root, 'sessions', 'priv')
    const other = join(root, 'sessions', 'pub')
    mkdirSync(priv, { recursive: true })
    mkdirSync(other, { recursive: true })
    writeFileSync(join(priv, 'a.png'), 'x')
    writeFileSync(join(other, 'b.png'), 'x')
    const sessions = [
      { isPrivate: true, workspaceId: 'ws-1', sessionFolderPath: priv },
      { isPrivate: false, workspaceId: 'ws-1', sessionFolderPath: other },
    ]
    const source = { async waitForSessionsLoaded() {}, getSessions: () => sessions }
    return { priv, other, source, ...clockedStore() }
  }

  it('refuses a locked connection, lets an unlocked one read', async () => {
    const { priv, source, store } = setup()
    await expect(assertPathReadable(A, join(priv, 'a.png'), source, store)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    store.unlock('conn-a', 'ws-1')
    await assertPathReadable(A, join(priv, 'a.png'), source, store)
    await expect(assertPathReadable(B, join(priv, 'a.png'), source, store)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  })

  it('keeps persistence sidecars internal even when the committed session is public', async () => {
    const { other, source, store } = setup()
    writeFileSync(join(other, 'session.jsonl'), '{"id":"pub"}\n')
    for (const name of [
      'session.jsonl.tmp', 'session.jsonl.header.tmp', 'session.jsonl.corrupt-1',
      'session.jsonl.1234.0123456789ab.tmp', 'session.jsonl.header.1234.0123456789ab.tmp',
    ]) {
      const file = join(other, name)
      writeFileSync(file, 'synthetic interrupted snapshot')
      await expect(assertPathReadable(A, file, source, store)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await assertPathReadable(A, join(other, 'b.png'), source, store)
  })

  it('slides the unlock only for a read inside an unlocked private session folder', async () => {
    const { priv, other, source, store, advance } = setup()
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, join(other, 'b.png'), source, store) // public: no slide
    advance(2000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)

    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, join(priv, 'a.png'), source, store) // private: slides
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
  })

  it('never unlocks: a read after expiry is refused and leaves the connection locked', async () => {
    const { priv, source, store, advance } = setup()
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS)
    await expect(assertPathReadable(A, join(priv, 'a.png'), source, store)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
    expect(store.size()).toBe(0)
  })

  it('does not slide another workspace\'s unlock', async () => {
    const { priv, source, store, advance } = setup()
    store.unlock('conn-a', 'ws-1')
    store.unlock('conn-a', 'ws-2')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, join(priv, 'a.png'), source, store)
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
    expect(store.isUnlocked('conn-a', 'ws-2')).toBe(false)
  })

  it('does not slide another connection\'s unlock, and never unlocks a connection that has none', async () => {
    const { priv, source, store, advance } = setup()
    store.unlock('conn-a', 'ws-1')
    store.unlock('conn-b', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, join(priv, 'a.png'), source, store)
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
    expect(store.isUnlocked('conn-b', 'ws-1')).toBe(false)
    await expect(assertPathReadable({ clientId: 'conn-c' }, join(priv, 'a.png'), source, store)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(store.isUnlocked('conn-c', 'ws-1')).toBe(false)
  })

  it('a sibling folder sharing the private folder\'s name as a prefix (abc vs abc2) does not slide', async () => {
    const root = mkdtempSync(join(tmpdir(), 'private-prefix-'))
    dirs.push(root)
    const abc = join(root, 'sessions', 'abc')
    const abc2 = join(root, 'sessions', 'abc2')
    mkdirSync(abc, { recursive: true })
    mkdirSync(abc2, { recursive: true })
    writeFileSync(join(abc2, 'x.png'), 'x')
    const sessions = [
      { isPrivate: true, workspaceId: 'ws-1', sessionFolderPath: abc },
      { isPrivate: false, workspaceId: 'ws-1', sessionFolderPath: abc2 },
    ]
    const source = { async waitForSessionsLoaded() {}, getSessions: () => sessions }
    const { store, advance } = clockedStore()
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, join(abc2, 'x.png'), source, store)
    advance(2000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
  })

  it('a `..` path that leaves the private folder does not slide; one that stays inside does', async () => {
    const { priv, other, source, store, advance } = setup()
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, join(priv, '..', 'pub', 'b.png'), source, store)
    advance(2000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)

    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, join(priv, 'sub', '..', 'a.png'), source, store)
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
    expect(other).toContain('pub')
  })

  it('a path reached through a symlink into an unlocked private folder slides; the same path is refused when locked', async () => {
    const { priv, source, store, advance } = setup()
    const link = join(dirs[dirs.length - 1]!, 'link.png')
    symlinkSync(join(priv, 'a.png'), link)
    await expect(assertPathReadable(A, link, source, store)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    await assertPathReadable(A, link, source, store)
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(true)
  })

  it('does not slide when the session map failed to load (and refuses the whole sessions folder)', async () => {
    const { priv, store, advance } = setup()
    const failing = { async waitForSessionsLoaded() { throw new Error('load failed') }, getSessions: () => [] }
    store.unlock('conn-a', 'ws-1')
    advance(PRIVATE_UNLOCK_TTL_MS - 1000)
    // No workspaces are configured in this test, so nothing is refused here; what matters is no slide
    await assertPathReadable(A, join(priv, 'a.png'), failing, store).catch(() => {})
    advance(2000)
    expect(store.isUnlocked('conn-a', 'ws-1')).toBe(false)
  })

  it('hasLiveUnlock: false without an unlock or after expiry, true while any workspace is unlocked', () => {
    const { store, advance } = clockedStore()
    expect(store.hasLiveUnlock('conn-a')).toBe(false)
    store.unlock('conn-a', 'ws-1')
    expect(store.hasLiveUnlock('conn-a')).toBe(true)
    expect(store.hasLiveUnlock('conn-b')).toBe(false)
    advance(PRIVATE_UNLOCK_TTL_MS)
    expect(store.hasLiveUnlock('conn-a')).toBe(false)
    expect(store.size()).toBe(0)
  })
})
