/**
 * SessionManager side of Private hardening (#40, #41): turning Private off waits for the session
 * load and flushes in parallel, and `setSessionPrivate` does not re-read config.json per call.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSessionFilePath, readSessionHeader } from '@craft-agent/shared/sessions'
import { SessionManager, createManagedSession } from './SessionManager'
import { ownershipKey, readRecoveryOwnership, writeRecoveryOwnership } from './sdk-recovery-ownership'
import { mkdirSync } from 'node:fs'

type Managed = ReturnType<typeof createManagedSession>
type Internals = {
  sessions: Map<string, Managed>
  persistSession(session: Managed): void
  privateEnabledCache: Map<string, { signature: string; enabled: boolean }>
  privateSessionsEnabled(rootPath: string): boolean
  recoveryOwnershipWrites: Map<string, Promise<void>>
  captureFreshRecoveryOwnership(session: Managed, sdkSessionId: string, sdkCwd: string): Promise<void>
}

describe('Private: clearPrivateSessions and setSessionPrivate', () => {
  let root: string
  let manager: SessionManager
  let runtime: Internals
  const workspace = () => ({ id: 'fixture', slug: 'fixture', name: 'Fixture', rootPath: root, createdAt: 1 })

  const writeConfig = (privateSessions: boolean) =>
    writeFileSync(join(root, 'config.json'), JSON.stringify({ id: 'fixture', name: 'Fixture', ...(privateSessions ? { privateSessions: { pinHash: 'x', pinSalt: 'y', enabledAt: 1 } } : {}) }))

  async function addSession(id: string, isPrivate: boolean, parentSessionId?: string) {
    const session = createManagedSession({ id, name: id, parentSessionId }, workspace(), { messagesLoaded: true })
    session.isPrivate = isPrivate || undefined
    runtime.sessions.set(id, session)
    runtime.persistSession(session)
    await manager.flushAllSessions() // the header must exist on disk before setSessionPrivate patches it
    return session
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'private-clear-'))
    writeConfig(true)
    manager = new SessionManager()
    manager.setEventSink(() => {})
    // A manager that was never initialized never opens its load gate; these tests have nothing to load
    manager.waitForSessionsLoaded = async () => {}
    runtime = manager as unknown as Internals
  })

  afterEach(async () => {
    await manager.flushAllSessions()
    rmSync(root, { recursive: true, force: true })
  })

  it('clearPrivateSessions waits for the session load, so sessions still loading are not left hidden', async () => {
    const loaded = Promise.withResolvers<void>()
    manager.waitForSessionsLoaded = () => loaded.promise
    const done = manager.clearPrivateSessions('fixture')
    let settled = false
    void done.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(settled).toBe(false)

    // The background load finishes and adds a private session that was not in the map before
    const late = await addSession('late', true)
    loaded.resolve()
    expect(await done).toBe(1)
    expect(late.isPrivate).toBeUndefined()
    expect(readSessionHeader(getSessionFilePath(root, 'late'))?.isPrivate).toBeFalsy()
  })

  it('clearPrivateSessions does not run when loading failed: the error reaches the caller, nothing is half-done', async () => {
    const live = await addSession('live', true)
    manager.waitForSessionsLoaded = () => Promise.reject(new Error('load failed'))
    await expect(manager.clearPrivateSessions('fixture')).rejects.toThrow('load failed')
    expect(live.isPrivate).toBe(true)
  })

  it('clears every private session of the workspace in parallel, families included, and leaves other workspaces alone', async () => {
    const parent = await addSession('parent', true)
    const child = await addSession('child', true, 'parent')
    const solo = await addSession('solo', true)
    const publicOne = await addSession('public', false)
    const otherWorkspace = createManagedSession({ id: 'other', name: 'other' }, { ...workspace(), id: 'other-ws' }, { messagesLoaded: true })
    otherWorkspace.isPrivate = true
    runtime.sessions.set('other', otherWorkspace)

    expect(await manager.clearPrivateSessions('fixture')).toBe(3)
    for (const session of [parent, child, solo, publicOne]) expect(session.isPrivate).toBeUndefined()
    expect(otherWorkspace.isPrivate).toBe(true)
    for (const id of ['parent', 'child', 'solo']) expect(readSessionHeader(getSessionFilePath(root, id))?.isPrivate).toBeFalsy()
  })

  it('one session failing to persist does not skip the others, and the failure is not thrown', async () => {
    const good1 = await addSession('good-1', true)
    await addSession('bad', true)
    const good2 = await addSession('good-2', true)
    const original = manager.setSessionPrivate.bind(manager)
    manager.setSessionPrivate = async (id: string, isPrivate: boolean, authorize?: (id: string) => void) => {
      if (id === 'bad') throw new Error('disk full')
      return original(id, isPrivate, authorize)
    }
    // 2 moved, 1 failed (and logged): the count reports what actually moved
    expect(await manager.clearPrivateSessions('fixture')).toBe(2)
    expect(good1.isPrivate).toBeUndefined()
    expect(good2.isPrivate).toBeUndefined()
    expect(runtime.sessions.get('bad')!.isPrivate).toBe(true)
  })

  it('works with no private sessions and with Private already removed from config.json', async () => {
    writeConfig(false)
    expect(await manager.clearPrivateSessions('fixture')).toBe(0)
    const stuck = await addSession('stuck', true)
    expect(await manager.clearPrivateSessions('fixture')).toBe(1)
    expect(stuck.isPrivate).toBeUndefined()
  })

  it('setSessionPrivate(true) reads config.json once while it is unchanged', async () => {
    const first = await addSession('a', false)
    await addSession('b', false)
    await manager.setSessionPrivate('a', true)
    const entry = runtime.privateEnabledCache.get(root)!
    expect(entry.enabled).toBe(true)
    // Plant a marker in the cache: if the next call re-parsed the file it would overwrite it
    runtime.privateEnabledCache.set(root, { ...entry, enabled: false })
    await expect(manager.setSessionPrivate('b', true)).rejects.toThrow('not enabled')
    expect(first.isPrivate).toBe(true)
  })

  it('the cache follows config.json: turning Private off or removing it by hand is seen at once', async () => {
    await addSession('a', false)
    await manager.setSessionPrivate('a', true)
    await manager.setSessionPrivate('a', false)
    // Removed from config.json (here with a rewrite of a different size)
    writeFileSync(join(root, 'config.json'), JSON.stringify({ id: 'fixture', name: 'Fixture' }))
    await expect(manager.setSessionPrivate('a', true)).rejects.toThrow('not enabled')
    writeConfig(true)
    await manager.setSessionPrivate('a', true)
    expect(runtime.sessions.get('a')!.isPrivate).toBe(true)
    expect(readFileSync(join(root, 'config.json'), 'utf8')).toContain('privateSessions')
  })

  it('a workspace without a config.json is not enabled', async () => {
    rmSync(join(root, 'config.json'))
    await addSession('a', false)
    await expect(manager.setSessionPrivate('a', true)).rejects.toThrow('not enabled')
  })

  it('captures a private floor when fresh initialization races a privacy move', async () => {
    const previous = process.env.CRAFT_CONFIG_DIR
    process.env.CRAFT_CONFIG_DIR = join(root, 'isolated-config')
    try {
      const session = await addSession('racing', false)
      const gate = Promise.withResolvers<void>()
      runtime.recoveryOwnershipWrites.set(session.id, gate.promise)
      const move = manager.setSessionPrivate(session.id, true)
      expect(session.isPrivate).toBeFalsy()
      await runtime.captureFreshRecoveryOwnership(session, '12345678-1234-1234-1234-123456789abc', root)
      expect((await readRecoveryOwnership(root, session.id))?.isPrivate).toBe(true)
      gate.resolve()
      await move
      expect((await readRecoveryOwnership(root, session.id))?.isPrivate).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.CRAFT_CONFIG_DIR
      else process.env.CRAFT_CONFIG_DIR = previous
    }
  })

  it('raises existing recovery privacy, permits absence, and refuses corrupt ownership', async () => {
    const previous = process.env.CRAFT_CONFIG_DIR
    process.env.CRAFT_CONFIG_DIR = join(root, 'isolated-config')
    try {
      const bound = await addSession('bound', false)
      await addSession('missing', false)
      const corrupt = await addSession('corrupt', false)
      await writeRecoveryOwnership({ workspaceRoot: root, sessionId: bound.id, sdkCwd: root, sdkSessionId: '12345678-1234-1234-1234-123456789abc', isPrivate: false })
      await manager.setSessionPrivate(bound.id, true)
      await manager.setSessionPrivate(bound.id, false)
      expect((await readRecoveryOwnership(root, bound.id))?.isPrivate).toBe(true)
      await manager.setSessionPrivate('missing', true)
      expect(runtime.sessions.get('missing')?.isPrivate).toBe(true)
      const dir = join(root, 'isolated-config', 'sdk-recovery-ownership')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${ownershipKey(root, corrupt.id)}.json`), '{')
      await expect(manager.setSessionPrivate(corrupt.id, true)).rejects.toThrow('Invalid recovery ownership')
      expect(corrupt.isPrivate).toBeUndefined()
      expect(readSessionHeader(getSessionFilePath(root, corrupt.id))?.isPrivate).toBeFalsy()
    } finally {
      if (previous === undefined) delete process.env.CRAFT_CONFIG_DIR
      else process.env.CRAFT_CONFIG_DIR = previous
    }
  })
})
