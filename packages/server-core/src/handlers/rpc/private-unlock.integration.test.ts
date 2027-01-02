/**
 * The Private PIN flow against a real workspace config and real ripgrep (#14, #13 server part):
 * unlock with the PIN per connection, wrong PIN, lock, change PIN and disable clearing every
 * connection, content search excluding private session files unless unlocked + includePrivate,
 * and drafts of locked private sessions left out.
 *
 * Config paths are captured at import time, so this runs in a subprocess with its own
 * CRAFT_CONFIG_DIR (same pattern as sessions/project-inheritance.test.ts).
 */
import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

it('enforces the Private PIN per connection for unlock, lock, PIN change, disable, search and drafts', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'private-unlock-'))
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { mkdirSync, writeFileSync } from 'node:fs'
      import { randomBytes, scryptSync } from 'node:crypto'
      import { join } from 'node:path'
      import { addWorkspace, saveConfig, setSessionDraft, addLlmConnection } from '@craft-agent/shared/config'
      import { getCredentialManager } from '@craft-agent/shared/credentials'
      import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
      import { setSearchPlatform, sessionExcludeGlobArgs } from './packages/server-core/src/services/search.ts'
      import { registerSettingsHandlers } from './packages/server-core/src/handlers/rpc/settings.ts'
      import { registerSessionsHandlers } from './packages/server-core/src/handlers/rpc/sessions.ts'
      import { registerFilesHandlers } from './packages/server-core/src/handlers/rpc/files.ts'
      import { loadWorkspaceConfig, saveWorkspaceConfig } from '@craft-agent/shared/workspaces'
      import { PrivateUnlockStore } from './packages/server-core/src/sessions/private-access.ts'

      saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
      const workspace = addWorkspace({ name: 'Test', rootPath: join(process.env.CRAFT_CONFIG_DIR, 'workspaces', 'test') })
      const sessionsDir = join(workspace.rootPath, 'sessions')
      const sessions = new Map()
      const addSession = (id, isPrivate) => {
        const dir = join(sessionsDir, id)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'session.jsonl'), JSON.stringify({ id }) + '\\n' + JSON.stringify({ type: 'user', content: 'the needle is here' }) + '\\n')
        sessions.set(id, { id, workspaceId: workspace.id, workspaceName: 'Test', name: id + ' name', isPrivate: isPrivate || undefined, lastMessageAt: 1, messages: [], isProcessing: false, sessionFolderPath: dir })
      }
      addSession('pub-1', false)
      addSession('priv-1', true)

      const moved = []
      let loadFailed = false
      const sessionManager = {
        async waitForSessionsLoaded() { if (loadFailed) throw new Error('load failed') },
        getSessionPath: (id) => sessions.get(id)?.sessionFolderPath ?? null,
        getSessions: (wsId) => [...sessions.values()].filter(s => !wsId || s.workspaceId === wsId).map(s => ({ ...s })),
        getSessionSnapshot: (id) => sessions.has(id) ? { ...sessions.get(id) } : null,
        async getSession(id) { return sessions.has(id) ? { ...sessions.get(id) } : null },
        async clearPrivateSessions(wsId) { for (const s of sessions.values()) if (s.isPrivate) { s.isPrivate = undefined; moved.push(s.id) } return moved.length },
      }
      const handlers = new Map()
      const server = { handle: (c, h) => handlers.set(c, h), push() {}, async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [] }
      const logger = { info() {}, warn() {}, error() {}, debug() {} }
      const store = new PrivateUnlockStore()
      const deps = { sessionManager, platform: { logger }, privateUnlocks: store }
      registerSettingsHandlers(server, deps)
      registerSessionsHandlers(server, deps)
      registerFilesHandlers(server, deps)
      setSearchPlatform({ appRootPath: process.cwd(), resourcesPath: process.cwd(), isPackaged: false, logger })
      const call = (clientId, channel, ...args) => handlers.get(channel)({ clientId, workspaceId: workspace.id, webContentsId: null }, ...args)
      const isLocked = (p) => p.then(() => false, e => e.code === 'PRIVATE_LOCKED' && /\\bPRIVATE_LOCKED\\b/.test(e.message))
      const searchIds = async (clientId, options) => (await call(clientId, RPC_CHANNELS.sessions.SEARCH_CONTENT, workspace.id, 'needle', undefined, options)).map(r => r.sessionId).sort()

      assert.deepEqual(await call('a', RPC_CHANNELS.workspace.PRIVATE_ENABLE, workspace.id, '123456'), { ok: true })
      const controller = new AbortController()
      const attached = { clientId: 'a', workspaceId: workspace.id, webContentsId: null, workspaceAttachment: { id: 'attachment', signal: controller.signal } }
      const getPolicy = handlers.get(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY)
      const setPolicy = handlers.get(RPC_CHANNELS.privacy.SET_DEFAULT_PRIVATE_MODE)
      const emptyPolicy = { defaultPrivateMode: 'standard', legacyPrivateFallbackAvailable: true, admissionAvailable: false, managedPiHost: { support: process.platform === 'linux' ? 'supported' : 'unsupported', releaseQualified: false }, consentScope: 'attachment', policyVersion: 'private-policy-v1', strictAvailable: false, providers: [] }
      assert.deepEqual(await getPolicy(attached, workspace.id), emptyPolicy)
      assert.deepEqual(await setPolicy(attached, workspace.id, 'strict'), { ...emptyPolicy, defaultPrivateMode: 'strict', legacyPrivateFallbackAvailable: false })
      assert.equal(loadWorkspaceConfig(workspace.rootPath).defaultPrivateMode, 'strict')
      assert.deepEqual(await getPolicy(attached, workspace.id), { ...emptyPolicy, defaultPrivateMode: 'strict', legacyPrivateFallbackAvailable: false })
      assert.deepEqual(await setPolicy(attached, workspace.id, 'standard'), { ...emptyPolicy, legacyPrivateFallbackAvailable: false })
      assert.equal(loadWorkspaceConfig(workspace.rootPath).defaultPrivateMode, 'standard')
      await assert.rejects(setPolicy(attached, workspace.id, 'legacy'))
      await assert.rejects(getPolicy({ ...attached, workspaceId: 'other' }, workspace.id))
      controller.abort()
      await assert.rejects(getPolicy(attached, workspace.id))
      // Enabling does not unlock anything
      assert.equal(await isLocked(call('a', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv-1')), true)

      // Search while locked: private files are not scanned or returned, with or without includePrivate
      assert.deepEqual(await searchIds('a'), ['pub-1'])
      assert.deepEqual(await searchIds('a', { includePrivate: true }), ['pub-1'])

      // Wrong PIN: still locked
      const wrong = await call('a', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '000000')
      assert.equal(wrong.ok, false)
      assert.equal(wrong.code, 'wrong_pin')
      assert.equal(wrong.attemptsLeft, 4)
      assert.equal(await isLocked(call('a', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv-1')), true)
      // Other failure paths carry a code too
      assert.equal((await call('a', RPC_CHANNELS.workspace.PRIVATE_ENABLE, workspace.id, '123456')).code, 'already_enabled')
      assert.equal((await call('a', RPC_CHANNELS.workspace.PRIVATE_CHANGE_PIN, workspace.id, '123456', '12')).code, 'invalid_format')
      // A client that keeps failing is locked out alone: the owner's connection still unlocks
      for (let i = 0; i < 5; i++) await call('attacker', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, 'abc')
      const lockedOut = await call('attacker', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      assert.equal(lockedOut.code, 'locked_out')
      assert.ok(lockedOut.retryAfterMs > 0)
      assert.equal(store.isUnlocked('attacker', workspace.id), false)

      // Right PIN: this connection only
      assert.deepEqual(await call('a', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456'), { ok: true })
      addLlmConnection({ slug: 'pi-test', name: 'Pi test', providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', defaultModel: 'gpt-4.1', createdAt: 1 })
      await getCredentialManager().setLlmApiKey('pi-test', 'synthetic-key')
      const consentController = new AbortController()
      const owner = { clientId: 'a', workspaceId: workspace.id, webContentsId: null, workspaceAttachment: { id: 'owner', signal: consentController.signal } }
      const ack = handlers.get(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER)
      const offer = (await getPolicy(owner, workspace.id)).providers.find(p => p.connectionSlug === 'pi-test')
      assert.equal(offer.availability, 'limited')
      assert.equal(offer.model, 'gpt-4.1')
      assert.equal(offer.acknowledgementToken, undefined)
      await assert.rejects(ack(owner, workspace.id, 'pi-test', 'private-policy-v1', 'synthetic-token'),
        process.platform === 'win32' ? /Privacy consent expired or changed/ : /Private consent unavailable/)
      assert.equal((await getPolicy(owner, workspace.id)).providers.find(p => p.connectionSlug === 'pi-test').acknowledged, false)
      const otherOwner = { ...owner, workspaceAttachment: { id: 'owner', signal: new AbortController().signal } }
      assert.equal((await getPolicy(otherOwner, workspace.id)).providers.find(p => p.connectionSlug === 'pi-test').acknowledged, false)
      await getCredentialManager().setLlmApiKey('pi-test', 'rotated-synthetic-key')
      assert.equal((await getPolicy(owner, workspace.id)).providers.find(p => p.connectionSlug === 'pi-test').acknowledged, false)
      await assert.rejects(ack(owner, workspace.id, 'pi-test', 'private-policy-v1', offer.acknowledgementToken))
      const nextOffer = (await getPolicy(owner, workspace.id)).providers.find(p => p.connectionSlug === 'pi-test')
      assert.equal(nextOffer.acknowledgementToken, undefined)
      await call('a', RPC_CHANNELS.workspace.PRIVATE_LOCK, workspace.id)
      await call('a', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      assert.equal((await getPolicy(owner, workspace.id)).providers.find(p => p.connectionSlug === 'pi-test').acknowledged, false)
      assert.equal((await call('a', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv-1')).id, 'priv-1')
      assert.equal(await isLocked(call('b', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv-1')), true)
      // After unlock, sessions:get returns the real name to this connection (the client refetches)
      assert.equal((await call('a', RPC_CHANNELS.sessions.GET)).find(s => s.id === 'priv-1').name, 'priv-1 name')
      assert.equal((await call('b', RPC_CHANNELS.sessions.GET)).find(s => s.id === 'priv-1').privateLocked, true)

      // Search: only an unlocked connection that asks for private sessions gets them
      assert.deepEqual(await searchIds('a', { includePrivate: true }), ['priv-1', 'pub-1'])
      assert.deepEqual(await searchIds('a'), ['pub-1'])
      assert.deepEqual(await searchIds('b', { includePrivate: true }), ['pub-1'])

      // Drafts: GET_ALL leaves out a locked private session's draft
      setSessionDraft('priv-1', { text: 'secret draft' })
      setSessionDraft('pub-1', { text: 'public draft' })
      assert.deepEqual(Object.keys(await call('b', RPC_CHANNELS.drafts.GET_ALL)).sort(), ['pub-1'])
      assert.deepEqual(Object.keys(await call('a', RPC_CHANNELS.drafts.GET_ALL)).sort(), ['priv-1', 'pub-1'])

      // Lock: this connection only
      await call('a', RPC_CHANNELS.workspace.PRIVATE_LOCK, workspace.id)
      assert.equal(await isLocked(call('a', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv-1')), true)

      // Changing the PIN ends every connection's unlock, including the caller's
      await call('a', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      await call('b', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      assert.deepEqual(await call('b', RPC_CHANNELS.workspace.PRIVATE_CHANGE_PIN, workspace.id, '123456', '654321'), { ok: true })
      assert.equal(await isLocked(call('a', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv-1')), true)
      assert.equal(await isLocked(call('b', RPC_CHANNELS.sessions.GET_MESSAGES, 'priv-1')), true)
      assert.equal((await call('a', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')).ok, false)
      assert.deepEqual(await call('a', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '654321'), { ok: true })

      // Disabling Private clears every connection's unlock for the workspace
      sessions.get('priv-1').privacyMode = 'strict'
      await assert.rejects(call('b', RPC_CHANNELS.workspace.PRIVATE_DISABLE, workspace.id, '654321'), /Private policy sessions/)
      assert.ok(loadWorkspaceConfig(workspace.rootPath).privateSessions)
      assert.equal(sessions.get('priv-1').isPrivate, true)
      assert.equal(moved.length, 0)
      delete sessions.get('priv-1').privacyMode
      assert.deepEqual(await call('b', RPC_CHANNELS.workspace.PRIVATE_DISABLE, workspace.id, '654321'), { ok: true, moved: 1 })
      assert.equal(store.size(), 0)

      // Legacy hash (scrypt defaults, no parameter fields): a wrong PIN leaves it alone, the right one upgrades it
      assert.deepEqual(await call('a', RPC_CHANNELS.workspace.PRIVATE_ENABLE, workspace.id, '111111'), { ok: true })
      const legacySalt = randomBytes(16)
      const legacy = { pinHash: scryptSync('111111', legacySalt, 32).toString('hex'), pinSalt: legacySalt.toString('hex'), enabledAt: 42 }
      const legacyConfig = loadWorkspaceConfig(workspace.rootPath)
      legacyConfig.privateSessions = legacy
      saveWorkspaceConfig(workspace.rootPath, legacyConfig)
      assert.equal((await call('c', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '222222')).ok, false)
      assert.deepEqual(loadWorkspaceConfig(workspace.rootPath).privateSessions, legacy)
      assert.deepEqual(await call('c', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '111111'), { ok: true })
      const upgraded = loadWorkspaceConfig(workspace.rootPath).privateSessions
      assert.equal(upgraded.kdf, 'scrypt')
      assert.equal(upgraded.N, 131072)
      assert.equal(upgraded.enabledAt, 42)
      assert.notEqual(upgraded.pinHash, legacy.pinHash)
      assert.deepEqual(await call('d', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '111111'), { ok: true })

      // Two connections unlocking the same legacy hash at once both succeed (the second finds it already re-hashed)
      const putLegacy = (pin) => {
        const salt = randomBytes(16)
        const config = loadWorkspaceConfig(workspace.rootPath)
        config.privateSessions = { pinHash: scryptSync(pin, salt, 32).toString('hex'), pinSalt: salt.toString('hex'), enabledAt: 7 }
        saveWorkspaceConfig(workspace.rootPath, config)
      }
      putLegacy('111111')
      const both = await Promise.all([
        call('e', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '111111'),
        call('f', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '111111'),
      ])
      assert.deepEqual(both, [{ ok: true }, { ok: true }])
      assert.equal(loadWorkspaceConfig(workspace.rootPath).privateSessions.kdf, 'scrypt')

      // A PIN change racing a migrating unlock: the new PIN stays, whatever the order
      putLegacy('111111')
      const [, changed] = await Promise.all([
        call('g', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '111111'),
        call('h', RPC_CHANNELS.workspace.PRIVATE_CHANGE_PIN, workspace.id, '111111', '333333'),
      ])
      assert.deepEqual(changed, { ok: true })
      assert.equal((await call('i', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '111111')).ok, false)
      assert.deepEqual(await call('i', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '333333'), { ok: true })
      assert.equal(loadWorkspaceConfig(workspace.rootPath).privateSessions.kdf, 'scrypt')
      // A disable racing a migrating unlock: Private stays off
      putLegacy('333333')
      await Promise.all([
        call('j', RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '333333'),
        call('k', RPC_CHANNELS.workspace.PRIVATE_DISABLE, workspace.id, '333333'),
      ])
      assert.equal(loadWorkspaceConfig(workspace.rootPath).privateSessions, undefined)
      assert.equal(store.size(), 0)

      // The exclusion is applied by ripgrep itself: list the files it would read
      const rg = join(process.cwd(), 'node_modules', '@vscode', 'ripgrep', 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg')
      const listed = Bun.spawnSync([rg, '--files', '-g', '**/session.jsonl', ...sessionExcludeGlobArgs(['priv-1']), sessionsDir]).stdout.toString()
      assert.ok(listed.includes(join('pub-1', 'session.jsonl')), listed)
      assert.ok(!listed.includes('priv-1'), listed)
      assert.throws(() => sessionExcludeGlobArgs(['../x']), /unexpected id/)
      assert.throws(() => sessionExcludeGlobArgs(['a*']), /unexpected id/)

      // If the session map couldn't load, nothing tells private sessions apart: fail closed
      loadFailed = true
      sessions.get('priv-1').isPrivate = true
      assert.deepEqual(await searchIds('a', { includePrivate: true }), [])
      assert.deepEqual(await call('a', RPC_CHANNELS.drafts.GET_ALL), {})
      assert.equal(await isLocked(call('a', RPC_CHANNELS.drafts.GET, 'pub-1')), true)
      assert.equal(await isLocked(call('a', RPC_CHANNELS.file.READ, join(sessionsDir, 'pub-1', 'session.jsonl'))), true)
      assert.equal(await isLocked(call('a', RPC_CHANNELS.fs.LIST_DIRECTORY, join(sessionsDir, 'priv-1'))), true)
      // Files outside the sessions folder still read
      writeFileSync(join(workspace.rootPath, 'readme.md'), 'ok')
      assert.equal(await call('a', RPC_CHANNELS.file.READ, join(workspace.rootPath, 'readme.md')), 'ok')
      loadFailed = false
      assert.equal((await call('a', RPC_CHANNELS.file.READ, join(sessionsDir, 'pub-1', 'session.jsonl'))).includes('needle'), true)
      assert.equal(await isLocked(call('a', RPC_CHANNELS.file.READ, join(sessionsDir, 'priv-1', 'session.jsonl'))), true)
      console.log('PRIVATE_FLOW_OK')
    `], {
      cwd: fileURLToPath(new URL('../../../../../', import.meta.url)),
      env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.stderr.toString()).not.toContain('AssertionError')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('PRIVATE_FLOW_OK')
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 120_000)
