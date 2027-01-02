import { expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.MUSE_PIN_FLOOR_CHILD) {
  it('fences Windows PIN removal against Muse evidence and concurrent publication', async () => {
    const home = mkdtempSync(join(tmpdir(), 'muse-pin-floor-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], { env: { ...process.env, HOME: home,
      CRAFT_CONFIG_DIR: join(home, 'config'), MUSE_PIN_FLOOR_CHILD: '1' }, stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 60000)
} else {
  it('requires absent evidence plus a clean scan and rejects a crossed publication window', async () => {
    let evidence: 'present' | 'absent' | 'unknown' = 'absent'
    let hold: { entered: () => void; wait: Promise<void> } | undefined
    mock.module('../../sessions/private-muse-admission', () => ({ PrivateMuseAdmission: class {
      async workspaceEvidence() { if (hold) { const current = hold; current.entered(); await current.wait }; return evidence }
    } }))
    const config = await import('@craft-agent/shared/config')
    const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
    const { registerSettingsHandlers } = await import('./settings')
    const { beginMusePublication } = await import('../../sessions/private-policy/muse-publication-window')
    config.saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = config.addWorkspace({ name: 'Fixture', rootPath: join(process.env.HOME!, 'workspace') })
    const handlers = new Map<string, any>()
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    registerSettingsHandlers({ handle: (name: string, fn: unknown) => handlers.set(name, fn) } as never,
      { sessionManager: { waitForSessionsLoaded: async () => {}, getSessions: () => [], clearPrivateSessions: async () => 0 },
        platform: { logger } } as never)
    const ctx = { clientId: 'client', workspaceId: workspace.id, webContentsId: null }
    const enable = () => handlers.get(RPC_CHANNELS.workspace.PRIVATE_ENABLE)(ctx, workspace.id, '123456')
    const disable = () => handlers.get(RPC_CHANNELS.workspace.PRIVATE_DISABLE)(ctx, workspace.id, '123456')
    const originalPlatform = process.platform
    try {
      expect((await enable()).ok).toBe(true)
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
      expect((await disable()).ok).toBe(true)
      expect((await enable()).ok).toBe(true)
      for (const state of ['present', 'unknown'] as const) {
        evidence = state
        await expect(disable()).rejects.toThrow('Private policy sessions')
      }
      evidence = 'absent'
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      hold = { entered: () => entered.resolve(), wait: release.promise }
      const pending = disable()
      await entered.promise
      const endPublication = beginMusePublication(workspace.id)
      endPublication()
      release.resolve()
      hold = undefined
      await expect(pending).rejects.toThrow('Private policy sessions')
      const endPending = beginMusePublication(workspace.id)
      await expect(disable()).rejects.toThrow('publication is in progress')
      endPending()
      const invalidDir = join(workspace.rootPath, 'sessions', 'uncertain')
      mkdirSync(invalidDir, { recursive: true })
      writeFileSync(join(invalidDir, 'session.jsonl'), 'not a header\n')
      await expect(disable()).rejects.toThrow('Private policy sessions')
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
      mock.restore()
    }
  }, 30000)
}
