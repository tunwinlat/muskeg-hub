import { expect, mock, spyOn, test, afterEach } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as storage from '@craft-agent/shared/config/storage'
import { SessionManager, createManagedSession } from './SessionManager'

afterEach(() => mock.restore())

test('a native connection cannot be selected while a Private transition is in flight', async () => {
  const rootPath = mkdtempSync(join(tmpdir(), 'native-privacy-'))
  const workspace = { id: 'test', slug: 'test', name: 'Test', rootPath, createdAt: 0 }
  const managed = createManagedSession({ id: 'test' }, workspace, { messagesLoaded: true })
  const sm = new SessionManager()
  const internal = sm as any
  internal.sessions.set(managed.id, managed)
  internal.recoveryPrivacyInFlight.set(managed.id, 1)
  spyOn(storage, 'getLlmConnection').mockReturnValue({ slug: 'native', name: 'Native', providerType: 'muse', authType: 'none', createdAt: 0 })
  await expect(sm.setSessionConnection(managed.id, 'native')).rejects.toThrow('unavailable')
  expect(managed.llmConnection).toBeUndefined()
})

test('native history cannot become Private after its connection is removed', async () => {
  const rootPath = mkdtempSync(join(tmpdir(), 'native-history-'))
  const workspace = { id: 'test', slug: 'test', name: 'Test', rootPath, createdAt: 0 }
  const managed = createManagedSession({ id: 'test', sdkSessionId: 'muse:original' }, workspace, { messagesLoaded: true })
  const sm = new SessionManager()
  const internal = sm as any
  internal.sessions.set(managed.id, managed)
  internal.privateSessionsEnabled = () => true
  await expect(sm.setSessionPrivate(managed.id, true)).rejects.toThrow('cannot be made Private')
  expect(managed.isPrivate).not.toBe(true)
})
