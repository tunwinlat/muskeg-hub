import { afterEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as backend from '../../../shared/src/agent/backend/factory.ts'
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
