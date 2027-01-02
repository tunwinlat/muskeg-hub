import { expect, it } from 'bun:test'
import { SessionManager } from './SessionManager'

it('refuses a direct create while server admission is closed, without silently creating an ordinary session', async () => {
  const manager = Object.create(SessionManager.prototype) as SessionManager
  await expect(manager.createSession('workspace', {
    windowsDirect: { provider: 'muse' }, llmConnection: 'fixture', model: 'fixture-model',
    permissionMode: 'allow-all', enabledSourceSlugs: [],
  })).rejects.toThrow('Windows direct session creation is unavailable')
})
