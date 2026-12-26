import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as backend from '../../../shared/src/agent/backend/factory.ts'
import * as storage from '@craft-agent/shared/config/storage'
import type { LlmConnection } from '@craft-agent/shared/config'
import { loadSession } from '@craft-agent/shared/sessions'
import { SessionManager, createManagedSession } from './SessionManager.ts'

afterEach(() => { mock.restore() })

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
