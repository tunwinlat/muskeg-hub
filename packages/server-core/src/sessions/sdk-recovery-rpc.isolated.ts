import { expect, it } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, unlinkSync, rmSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { WsRpcServer } from '../transport/server'
import { WsRpcClient } from '../transport/client'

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
    const { createProject, updateProject, loadProject } = await import('@craft-agent/shared/projects')
    const { registerProjectsHandlers } = await import('../handlers/rpc/projects')
    const { loadSession } = await import('@craft-agent/shared/sessions')
    const { registerSessionsHandlers } = await import('../handlers/rpc/sessions')
    const { writeRecoveryOwnership } = await import('./sdk-recovery-ownership')
    const root = join(home, 'workspace'); mkdirSync(root, { recursive: true })
    saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = addWorkspace({ name: 'Test', rootPath: root })
    addLlmConnection({ slug: 'claude-test', name: 'Claude', providerType: 'anthropic', authType: 'api_key', createdAt: 1 } as never)
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    const platform = { logger, appRootPath: home, resourcesPath: home, isPackaged: false }
    setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])
    let unlocked = false
    const start = async () => {
      const manager = new SessionManager()
      await manager.initialize()
      await manager.waitForSessionsLoaded()
      const token = 'synthetic-test-token-with-sufficient-entropy'
      const server = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true, validateToken: async t => t === token, serverId: 'test' })
      registerSessionsHandlers(server, { sessionManager: manager, platform, privateUnlocks: { isUnlocked: () => unlocked } } as never)
      registerProjectsHandlers(server, { sessionManager: manager, platform } as never)
      await server.listen()
      const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { token, workspaceId: workspace.id, autoReconnect: false })
      client.connect()
      const deadline = Date.now() + 2000
      while (!client.isConnected) {
        if (Date.now() > deadline) throw new Error('client never connected')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      return { manager, server, client }
    }
    let pair = await start()
    const stop = async () => { await pair.manager.flushAllSessions(); pair.client.destroy(); await pair.server.close() }
    const project = createProject(root, { name: 'Recovery', workingDirectory: root })
    updateProject(root, project.slug, { mode: 'orchestration', orchestratorSessionId: 'original' })
    const call = (channel: string, ...args: unknown[]): Promise<any> => pair.client.invoke(channel, ...args)
    const rpc = RPC_CHANNELS.sessions
    const sdkId = '12345678-1234-4123-8123-123456789abc'
    const transcriptDir = join(home, '.claude', 'projects', encodeClaudeProjectCwd(root)); mkdirSync(transcriptDir, { recursive: true })
    const transcript = join(transcriptDir, `${sdkId}.jsonl`)
    // Exercise the pinned SDK's actual fork implementation against synthetic data.
    const { forkSession } = await import('@anthropic-ai/claude-agent-sdk')
    const { parseSdkTranscript } = await import('@craft-agent/shared/sessions/sdk-transcript-parser')
    const forkSourceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const firstUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const secondUuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const forkSource = join(transcriptDir, `${forkSourceId}.jsonl`)
    const sourceBody = [
      { type: 'user', sessionId: forkSourceId, uuid: firstUuid, parentUuid: null, isSidechain: false, cwd: root, message: { role: 'user', content: 'synthetic question' } },
      { type: 'assistant', sessionId: forkSourceId, uuid: secondUuid, parentUuid: firstUuid, isSidechain: false, cwd: root, message: { role: 'assistant', content: 'synthetic answer' } },
    ].map(value => JSON.stringify(value)).join('\n') + '\n'
    writeFileSync(forkSource, sourceBody)
    const fork = await forkSession(forkSourceId, { dir: root })
    const forkBytes = readFileSync(join(transcriptDir, `${fork.sessionId}.jsonl`))
    const parsedFork = parseSdkTranscript(forkBytes, fork.sessionId)
    expect(parsedFork.records.map(record => record.message.content)).toEqual(['synthetic question', 'synthetic answer'])
    expect((parsedFork.records[0] as unknown as { uuid: string }).uuid).not.toBe(firstUuid)
    expect(readFileSync(forkSource, 'utf8')).toBe(sourceBody)
    const body = JSON.stringify({ type: 'user', sessionId: sdkId, uuid: 'root', parentUuid: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'synthetic recovery message' } }) + '\n'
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
    const temporary = join(root, 'sessions', 'original', 'session.jsonl.tmp')
    writeFileSync(temporary, 'synthetic incomplete temporary file')
    const stale = new Date(Date.now() - 120_000)
    utimesSync(temporary, stale, stale)
    const temporaryBytes = readFileSync(temporary)
    expect(await call(rpc.GET_SDK_RECOVERY_STATUS, 'original')).toMatchObject({ outcome: 'eligible', canAdopt: true })
    expect(await call(rpc.PREVIEW_SDK_RECOVERY, 'original')).toMatchObject({ messageCount: 1, incompleteTail: false })
    const result = await call(rpc.RECOVER_SDK_SESSION, 'original')
    expect(result.sessionId).not.toBe('original')
    expect(result.canAdopt).toBe(true)
    const recovered = await call(rpc.GET_MESSAGES, result.sessionId)
    expect(recovered.messages.map((m: { content: string }) => m.content)).toContain('synthetic recovery message')
    expect(loadProject(root, project.slug)?.config.orchestratorSessionId).toBe('original')
    expect(readFileSync(temporary)).toEqual(temporaryBytes)
    await stop()
    pair = await start()
    expect(loadProject(root, project.slug)?.config.orchestratorSessionId).toBe('original')
    await call(RPC_CHANNELS.projects.ADOPT_RECOVERED_ORCHESTRATOR, project.slug, 'original', result.sessionId)
    expect(loadProject(root, project.slug)?.config.orchestratorSessionId).toBe(result.sessionId)
    await stop()
    pair = await start()
    expect(loadProject(root, project.slug)?.config.orchestratorSessionId).toBe(result.sessionId)
    const reloaded = await call(rpc.GET_MESSAGES, result.sessionId)
    expect(reloaded.messages.map((m: { content: string }) => m.content)).toContain('synthetic recovery message')
    const loaded = loadSession(root, result.sessionId)!
    expect(loaded.sdkSessionId).toBeUndefined()
    expect(loaded.messages.map(m => m.content)).toContain('synthetic recovery message')
    expect(readFileSync(header)).toEqual(original)
    expect(readdirSync(join(root, 'sessions', 'original')).some(name => name.startsWith('session.jsonl.corrupt-') && readFileSync(join(root, 'sessions', 'original', name)).equals(temporaryBytes))).toBe(true)
    expect(readFileSync(transcript, 'utf8')).toBe(body)
    const branchNode = (uuid: string, parentUuid: string | null) => JSON.stringify({ type: 'user', sessionId: sdkId, uuid, parentUuid, message: { role: 'user', content: uuid } })
    writeFileSync(transcript, JSON.stringify({ type: 'user', sessionId: sdkId, message: { role: 'user', content: 'unlinked' } }))
    const beforeUnlinked = readdirSync(join(root, 'sessions')).sort()
    await expect(call(rpc.PREVIEW_SDK_RECOVERY, 'original')).rejects.toMatchObject({ code: 'SDK_RECOVERY_UNSUPPORTED_LINEAGE' })
    await expect(call(rpc.RECOVER_SDK_SESSION, 'original')).rejects.toMatchObject({ code: 'SDK_RECOVERY_UNSUPPORTED_LINEAGE' })
    expect(readdirSync(join(root, 'sessions')).sort()).toEqual(beforeUnlinked)
    writeFileSync(transcript, [branchNode('a', null), branchNode('b', 'a'), branchNode('c', 'a')].join('\n'))
    const beforeBranch = readdirSync(join(root, 'sessions')).sort()
    await expect(call(rpc.PREVIEW_SDK_RECOVERY, 'original')).rejects.toMatchObject({ code: 'SDK_RECOVERY_UNSUPPORTED_LINEAGE' })
    await expect(call(rpc.RECOVER_SDK_SESSION, 'original')).rejects.toMatchObject({ code: 'SDK_RECOVERY_UNSUPPORTED_LINEAGE' })
    writeFileSync(transcript, [branchNode('a', null), JSON.stringify({ type: 'system', subtype: 'compact_boundary' }), branchNode('b', null)].join('\n'))
    await expect(call(rpc.PREVIEW_SDK_RECOVERY, 'original')).rejects.toMatchObject({ code: 'SDK_RECOVERY_UNSUPPORTED_LINEAGE' })
    await expect(call(rpc.RECOVER_SDK_SESSION, 'original')).rejects.toMatchObject({ code: 'SDK_RECOVERY_UNSUPPORTED_LINEAGE' })
    expect(readdirSync(join(root, 'sessions')).sort()).toEqual(beforeBranch)
    expect(readFileSync(header)).toEqual(original)
    writeFileSync(transcript, body)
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
    await stop()
  }, 30000)
}
