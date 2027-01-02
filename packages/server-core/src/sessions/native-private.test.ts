import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as backend from '../../../shared/src/agent/backend/factory.ts'
import * as storage from '@craft-agent/shared/config/storage'
import type { LlmConnection } from '@craft-agent/shared/config'
import { loadSession } from '@craft-agent/shared/sessions'
import { setTaskPrivate } from '@craft-agent/shared/tasks'
import { SessionManager, createManagedSession } from './SessionManager.ts'

afterEach(() => { mock.restore() })

test.skipIf(process.platform !== 'win32')('native turn registration, attachment, and private folders stay pinned', () => {
  const rootPath = resolve(mkdtempSync(join(tmpdir(), 'native-private-policy-')))
  const workspace = { id: 'workspace', name: 'Fixture', rootPath, createdAt: 0 }
  const managed = createManagedSession({ id: 'session', nativeProvider: 'muse' }, workspace as never)
  managed.agent = {} as never
  managed.isProcessing = true
  const manager = new SessionManager() as any
  let epoch = 'old-registration'
  spyOn(storage, 'readWorkspaceRecoveryRegistrations').mockImplementation(() => [{ id: workspace.id, rootPath, epoch }])
  manager.sessions.set(managed.id, managed)
  manager.nativeSessionRegistrations.set(managed, manager.readNativeSessionRegistration(workspace))
  let denied = ['first-private-folder']
  spyOn(manager, 'privateToolFolders').mockImplementation(() => [...denied])
  expect(manager.nativeTurnAuthority(managed, denied)).toBeUndefined()
  const controller = new AbortController()
  const owner = { workspaceId: workspace.id, workspaceRoot: rootPath, registrationEpoch: epoch,
    attachmentId: 'desktop-attachment', policyGeneration: epoch, signal: controller.signal,
    isCurrent: () => !controller.signal.aborted }
  manager.nativeTurnOwners.set(managed, { authority: owner, generation: managed.processingGeneration })
  const admitted = manager.nativeTurnAuthority(managed, denied)!
  expect(admitted.isCurrent()).toBe(true)
  expect(manager.canControlNativeTurn(managed.id, owner)).toBe(true)
  expect(manager.canControlNativeTurn(managed.id, { ...owner, attachmentId: 'other-window' })).toBe(false)
  expect(manager.canControlNativeTurn(managed.id, undefined)).toBe(false)

  denied = ['changed-private-folder']
  expect(admitted.isCurrent()).toBe(false)
  expect(manager.nativeTurnAuthority(managed, ['first-private-folder'])).toBeUndefined()
  const current = manager.nativeTurnAuthority(managed, denied)!
  expect(current.isCurrent()).toBe(true)

  setTaskPrivate(rootPath, 'policy-fixture', true)
  setTaskPrivate(rootPath, 'policy-fixture', false)
  expect(current.signal.aborted).toBe(true)
  expect(current.isCurrent()).toBe(false)
  const afterRevert = manager.nativeTurnAuthority(managed, denied)!
  expect(afterRevert.policyGeneration).not.toBe(current.policyGeneration)
  expect(afterRevert.isCurrent()).toBe(true)

  epoch = 'new-registration'
  expect(afterRevert.isCurrent()).toBe(false)
  expect(manager.nativeTurnAuthority(managed, denied)).toBeUndefined()
  controller.abort()
  expect(manager.canControlNativeTurn(managed.id, owner)).toBe(false)
})

for (const provider of ['antigravity', 'muse'] as const) {
  for (const cached of [false, true]) {
    test(`Private session rejects ${provider} before ${cached ? 'runtime refresh' : 'first creation'}`, async () => {
      const rootPath = mkdtempSync(join(tmpdir(), 'native-private-'))
      const workspace = { id: 'test', name: 'Test', rootPath, createdAt: Date.now() }
      const managed = createManagedSession({ id: 'private-test', isPrivate: true }, workspace as never, { messagesLoaded: true })
      if (cached) managed.agent = {} as never
      const sm = new SessionManager()
      spyOn(backend, 'resolveBackendContext').mockReturnValue({
        provider, resolvedModel: 'fixture', capabilities: { needsHttpPoolServer: false },
      } as ReturnType<typeof backend.resolveBackendContext>)
      const create = spyOn(backend, 'createBackendFromResolvedContext').mockImplementation(() => {
        throw new Error('Unexpected native runtime launch')
      })
      await expect((sm as any).getOrCreateAgent(managed)).rejects.toThrow('Private sessions')
      expect(create).not.toHaveBeenCalled()
    })
  }
}

test('native switching persists the bound provider and selects a model from the new connection', async () => {
  const rootPath = mkdtempSync(join(tmpdir(), 'native-switch-'))
  const workspace = { id: 'test', name: 'Test', rootPath, createdAt: 0 }
  const manager = new SessionManager()
  const managed = createManagedSession({ id: 'switch-test', model: 'old-model' }, workspace as never, { messagesLoaded: true })
  ;(manager as any).sessions.set(managed.id, managed)
  const muse: LlmConnection = { slug: 'work-account', name: 'Work', providerType: 'muse', authType: 'none', createdAt: 0, models: ['muse-model'], defaultModel: 'stale-model' }
  const antigravity: LlmConnection = { ...muse, slug: 'google-account', providerType: 'antigravity', models: ['agy-model'], defaultModel: 'agy-model' }
  const connections = new Map([muse, antigravity].map(connection => [connection.slug, connection]))
  spyOn(storage, 'getLlmConnection').mockImplementation(slug => connections.get(slug) ?? null)

  await manager.setSessionConnection(managed.id, muse.slug)
  expect(loadSession(rootPath, managed.id)).toMatchObject({ llmConnection: muse.slug, nativeProvider: 'muse', model: 'muse-model' })
  await expect(manager.updateSessionModel(managed.id, workspace.id, 'agy-model')).rejects.toThrow('active native agent connection')
  await manager.setSessionConnection(managed.id, antigravity.slug)
  expect(loadSession(rootPath, managed.id)).toMatchObject({ llmConnection: antigravity.slug, nativeProvider: 'antigravity', model: 'agy-model' })
  connections.delete(antigravity.slug)
  await expect((manager as any).getOrCreateAgent(managed)).rejects.toThrow('native agent connection for this session is unavailable')
})
