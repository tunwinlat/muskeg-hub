import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

it('returns the replacement warning only when supplied by the session manager', () => {
  const root = mkdtempSync(join(tmpdir(), 'replace-rpc-'))
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { join } from 'node:path'
      import { addWorkspace, saveConfig } from '@craft-agent/shared/config'
      import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
      import { registerProjectsHandlers } from './packages/server-core/src/handlers/rpc/projects.ts'
      saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
      const ws = addWorkspace({ name: 'Test', rootPath: join(process.env.CRAFT_CONFIG_DIR, 'workspace') })
      const handlers = new Map()
      const server = { handle: (channel, fn) => handlers.set(channel, fn), push() {} }
      let result = { id: 'p', slug: 'p', name: 'P', orchestratorSessionId: 'new' }
      const sessionManager = { replaceProjectOrchestrator: async () => result }
      registerProjectsHandlers(server, { platform: { logger: { info() {}, warn() {}, error() {} } }, sessionManager })
      const call = () => handlers.get(RPC_CHANNELS.projects.REPLACE_ORCHESTRATOR)({}, ws.id, 'p')
      assert.equal((await call()).unmovedMessagingPlatforms, undefined)
      result = { ...result, unmovedMessagingPlatforms: ['telegram'] }
      assert.deepEqual((await call()).unmovedMessagingPlatforms, ['telegram'])
    `], { cwd: fileURLToPath(new URL('../../../../../', import.meta.url)), env: { ...process.env, CRAFT_CONFIG_DIR: root }, stdout: 'pipe', stderr: 'pipe' })
    if (result.exitCode !== 0) throw new Error(result.stderr.toString())
    expect(result.exitCode).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
