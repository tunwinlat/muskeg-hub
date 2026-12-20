import { expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import type { HandlerFn, RpcServer } from '../transport/types'

// Bun caches homedir at startup; run the real handler in a child with a synthetic HOME.
if (!process.env.SDK_RECOVERY_TEST_CHILD) {
  it('runs the recovery RPC integration in a synthetic home', async () => {
    const home = mkdtempSync(join(tmpdir(), 'sdk-recovery-home-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, HOME: home, CRAFT_CONFIG_DIR: join(home, 'config'), SDK_RECOVERY_TEST_CHILD: '1' },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) } finally { rmSync(home, { recursive: true, force: true }) }
  }, 30000)
} else {
  it('recovers through RPC, protects originals and refuses untrusted or locked recovery', async () => {
    const home = homedir()
    const { addWorkspace, saveConfig, addLlmConnection } = await import('@craft-agent/shared/config')
    const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
    const { encodeClaudeProjectCwd } = await import('@craft-agent/shared/sessions/sdk-transcript-file')
    const { SessionManager, setSessionPlatform } = await import('./SessionManager')
    const { registerSessionsHandlers } = await import('../handlers/rpc/sessions')
    const { writeRecoveryOwnership } = await import('./sdk-recovery-ownership')
    const root = join(home, 'workspace'); mkdirSync(root, { recursive: true })
    saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = addWorkspace({ name: 'Test', rootPath: root })
    addLlmConnection({ slug: 'claude-test', name: 'Claude', providerType: 'anthropic', authType: 'api_key', createdAt: 1 } as never)
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const platform = { logger, appRootPath: home, resourcesPath: home, isPackaged: false }
    setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])
    const manager = new SessionManager(); manager.waitForSessionsLoaded = async () => {}
    const handlers = new Map<string, HandlerFn>()
    const server = { handle(channel: string, fn: HandlerFn) { handlers.set(channel, fn) }, push() {} } as unknown as RpcServer
    let unlocked = false
    registerSessionsHandlers(server, { sessionManager: manager, platform, privateUnlocks: { isUnlocked: () => unlocked } } as never)
    const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!({ clientId: 'test', workspaceId: workspace.id, webContentsId: null }, ...args)
    const rpc = RPC_CHANNELS.sessions
    const sdkId = '12345678-1234-4123-8123-123456789abc'
    const transcriptDir = join(home, '.claude', 'projects', encodeClaudeProjectCwd(root)); mkdirSync(transcriptDir, { recursive: true })
    const transcript = join(transcriptDir, `${sdkId}.jsonl`)
    const body = JSON.stringify({ type: 'user', sessionId: sdkId, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'synthetic recovery message' } }) + '\n'
    writeFileSync(transcript, body)
    const seed = async (id: string, isPrivate = false, binding = true) => {
      const dir = join(root, 'sessions', id); mkdirSync(dir, { recursive: true })
      const header = join(dir, 'session.jsonl.corrupt-1')
      writeFileSync(header, JSON.stringify({ id, sdkSessionId: sdkId, workingDirectory: root, llmConnection: 'claude-test', isPrivate }))
      if (binding) await writeRecoveryOwnership({ workspaceRoot: root, sessionId: id, sdkSessionId: sdkId, sdkCwd: root, isPrivate })
      return header
    }
    const header = await seed('original')
    const original = readFileSync(header)
    expect(await call(rpc.GET_SDK_RECOVERY_STATUS, 'original')).toMatchObject({ outcome: 'eligible', canAdopt: true })
    expect(await call(rpc.PREVIEW_SDK_RECOVERY, 'original')).toMatchObject({ messageCount: 1, incompleteTail: false })
    const result = await call(rpc.RECOVER_SDK_SESSION, 'original')
    expect(result.sessionId).not.toBe('original')
    expect(result.canAdopt).toBe(true)
    const recovered = await call(rpc.GET_MESSAGES, result.sessionId)
    expect(recovered.messages.map((m: { content: string }) => m.content)).toContain('synthetic recovery message')
    expect(readFileSync(header)).toEqual(original)
    expect(readFileSync(transcript, 'utf8')).toBe(body)
    await seed('untrusted', false, false)
    expect(await call(rpc.GET_SDK_RECOVERY_STATUS, 'untrusted')).toEqual({ outcome: 'unavailable' })
    await expect(call(rpc.PREVIEW_SDK_RECOVERY, 'untrusted')).rejects.toThrow('unavailable')
    await seed('private', true)
    expect(await call(rpc.GET_SDK_RECOVERY_STATUS, 'private')).toEqual({ outcome: 'unavailable' })
    await expect(call(rpc.RECOVER_SDK_SESSION, 'private')).rejects.toThrow('unavailable')
    unlocked = true
    expect(await call(rpc.GET_SDK_RECOVERY_STATUS, 'private')).toMatchObject({ outcome: 'eligible', canAdopt: false })
    writeFileSync(transcript, '')
    const before = readdirSync(join(root, 'sessions')).sort()
    await expect(call(rpc.RECOVER_SDK_SESSION, 'original')).rejects.toThrow()
    expect(readdirSync(join(root, 'sessions')).sort()).toEqual(before)
    unlinkSync(transcript)
    await expect(call(rpc.RECOVER_SDK_SESSION, 'original')).rejects.toThrow()
    expect(readdirSync(join(root, 'sessions')).sort()).toEqual(before)
    expect(readFileSync(header)).toEqual(original)
    await manager.flushAllSessions()
  }, 30000)
}
