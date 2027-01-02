import { expect, mock, spyOn, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const profile = await mkdtemp(join(tmpdir(), 'codex-admission-manager-'))
process.env.CRAFT_CONFIG_DIR = profile
mock.module('../../../shared/src/agent/backend/codex/private-tool-binding.ts', () => ({ privateToolTransport: () => true }))

const config = await import('@craft-agent/shared/config')
const backend = await import('@craft-agent/shared/agent/backend')
const sessions = await import('@craft-agent/shared/sessions')
const { SessionManager } = await import('./SessionManager.ts')
const workspace = { id: 'workspace', slug: 'workspace', name: 'Local', rootPath: join(profile, 'workspace'), createdAt: 0 }

test('ordinary host creation enrolls private Codex and only the first admitted turn receives a permit', async () => {
  const rootConfig = { workspaces: [workspace], activeWorkspaceId: workspace.id, activeSessionId: null }
  config.saveConfig(rootConfig)
  const context = spyOn(backend, 'resolveBackendContext').mockReturnValue({
    provider: 'codex', resolvedModel: 'codex/gpt-5.4',
  } as ReturnType<typeof backend.resolveBackendContext>)
  const permits: boolean[] = []
  const errors: string[] = []
  const manager = () => {
    const instance = new SessionManager() as any
    instance.decisionFeatureActive = () => false
    instance.setEventSink((_channel: unknown, _target: unknown, event: { type: string; error?: string }) => {
      if (event.type === 'error' && event.error) errors.push(event.error)
    })
    instance.setUpTurnAgent = async (managed: { agent: unknown }) => {
      const agent = {
        getModel: () => 'codex/gpt-5.4',
        getSessionId: () => null,
        async *chat() {
          const permit = instance.privateCodexFirstStarts.get(managed)?.()
          permits.push(permit?.take() === true)
          expect(permit?.take() ?? false).toBe(false)
          yield { type: 'complete' }
        },
      }
      managed.agent = agent
      return agent
    }
    return instance
  }
  const load = async () => {
    const restored = manager()
    restored.ingestWorkspaceSessions(workspace, await sessions.listSessionsAsync(workspace.rootPath))
    return restored
  }

  try {
    const instance = manager()
    const created = await instance.createSession(workspace.id, { name: 'Private Codex fixture' })
    expect(created).not.toHaveProperty('privateCodexBirthId')
    const header = sessions.readSessionHeader(sessions.getSessionFilePath(workspace.rootPath, created.id))
    expect(header?.privateCodexBirthId).toBeString()
    const restored = await load()
    await restored.sendMessage(created.id, 'first prompt')
    await restored.sendMessage(created.id, 'authentication retry', undefined, undefined, undefined, undefined, true)
    await sessions.clearSessionMessages(workspace.rootPath, created.id)
    const reopened = await load()
    await reopened.sendMessage(created.id, 'after restart with empty history')
    expect(permits).toEqual([true, false, false])
    expect(errors).toEqual([])

    const second = await reopened.createSession(workspace.id, { name: 'Retired registration fixture' })
    config.saveConfig({ ...rootConfig, workspaces: [], activeWorkspaceId: null })
    config.saveConfig(rootConfig)
    await reopened.sendMessage(second.id, 'after re-registration')
    expect(permits).toEqual([true, false, false])
    expect(errors).toContain('Private Codex admission is unavailable.')
  } finally {
    context.mockRestore()
    await rm(profile, { recursive: true, force: true })
  }
})
