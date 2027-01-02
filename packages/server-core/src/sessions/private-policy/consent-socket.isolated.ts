import { expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.PRIVATE_CONSENT_CHILD) {
  it('tests consent over a real socket with isolated configuration', async () => {
    const home = mkdtempSync(join(tmpdir(), 'private-consent-'))
    const child = Bun.spawn([process.execPath, 'test', import.meta.path], {
      env: { ...process.env, HOME: home, CRAFT_CONFIG_DIR: join(home, 'config'), PRIVATE_CONSENT_CHILD: '1' },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    try { expect({ code, output: out + err }).toMatchObject({ code: 0 }) }
    finally { rmSync(home, { recursive: true, force: true }) }
  }, 30000)
} else {
  it('binds acknowledgment to a live socket attachment', async () => {
    const real = await import('./managed-pi')
    let qualified = false
    mock.module('./managed-pi', () => ({ ...real, managedPiHostReadiness: () => ({ support: 'supported', releaseQualified: qualified, ready: qualified }) }))
    const muse = await import('./muse-consent')
    mock.module('./muse-consent', () => ({ ...muse, WINDOWS_STANDARD_MUSE_ADMISSION_READY: false }))
    const { saveConfig, loadStoredConfig, addWorkspace, addLlmConnection, updateLlmConnection } = await import('@craft-agent/shared/config')
    const { getCredentialManager } = await import('@craft-agent/shared/credentials')
    const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
    const { WsRpcServer } = await import('../../transport/server')
    const { WsRpcClient } = await import('../../transport/client')
    const { registerSettingsHandlers } = await import('../../handlers/rpc/settings')
    saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
    const workspace = addWorkspace({ name: 'Fixture', rootPath: join(process.env.HOME!, 'workspace') })
    addLlmConnection({ slug: 'pi-fixture', name: 'Fixture', providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', defaultModel: 'gpt-4.1', createdAt: 1 })
    await getCredentialManager().setLlmApiKey('pi-fixture', 'synthetic-key')
    const token = 'synthetic-test-token-with-sufficient-entropy'
    const server = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true, validateToken: async t => t === token, serverId: 'fixture' })
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    registerSettingsHandlers(server, { sessionManager: { waitForSessionsLoaded: async () => {}, getSessions: () => [] }, platform: { logger } } as never)
    await server.listen()
    const connect = async () => {
      const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { token, workspaceId: workspace.id, autoReconnect: false })
      client.connect()
      const deadline = Date.now() + 3000
      while (!client.isConnected) {
        if (Date.now() > deadline) throw new Error('socket connection timed out')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      return client
    }
    const first = await connect()
    let second: Awaited<ReturnType<typeof connect>> | undefined
    try {
      await first.invoke(RPC_CHANNELS.workspace.PRIVATE_ENABLE, workspace.id, '123456')
      await first.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      const policy = await first.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      const offer = policy.providers.find((provider: any) => provider.connectionSlug === 'pi-fixture')
      expect(policy.admissionAvailable).toBe(false)
      expect(policy.managedPiHost).toEqual({ support: 'supported', releaseQualified: false })
      expect(offer.availability).toBe('limited')
      expect(offer.acknowledgementToken).toBeUndefined()
      await expect(first.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', policy.policyVersion, 'unavailable')).rejects.toThrow('Private consent unavailable')
      qualified = true
      const qualifiedPolicy = await first.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      const qualifiedOffer = qualifiedPolicy.providers.find((provider: any) => provider.connectionSlug === 'pi-fixture')
      expect(qualifiedOffer.acknowledgementToken).toBeString()
      await first.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', qualifiedPolicy.policyVersion, qualifiedOffer.acknowledgementToken)
      const after = await first.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      expect(after.providers[0].acknowledged).toBe(true)
      second = await connect()
      await second.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
      const other = await second.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      expect(other.providers[0].acknowledged).toBe(false)
      await second.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', other.policyVersion, other.providers[0].acknowledgementToken)
      const retained = await first.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      expect(retained.providers[0].acknowledged).toBe(true)
      const pendingUnlock = first.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace.id, '123456')
        .then(() => false, () => true)
      await first.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, workspace.id)
      expect(await pendingUnlock).toBe(true)
      const locked = await first.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      expect(locked.providers[0].acknowledged).toBe(false)
      const otherStill = await second.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      expect(otherStill.providers[0].acknowledged).toBe(true)
      const unrelated = loadStoredConfig()!
      unrelated.activeSessionId = 'other-session'
      unrelated.activeWorkspaceId = null
      saveConfig(unrelated)
      addLlmConnection({ slug: 'other-fixture', name: 'Other', providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key', defaultModel: 'gpt-4.1', createdAt: 2 })
      updateLlmConnection('pi-fixture', { lastUsedAt: 123 })
      const afterUnrelated = await second.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      expect(afterUnrelated.providers.find((p: any) => p.connectionSlug === 'pi-fixture').acknowledged).toBe(true)
      updateLlmConnection('pi-fixture', { name: 'Changed' })
      updateLlmConnection('pi-fixture', { name: 'Fixture' })
      const reverted = await second.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any
      expect(reverted.providers.find((p: any) => p.connectionSlug === 'pi-fixture').acknowledged).toBe(false)
      const rotatedOffer = reverted.providers.find((p: any) => p.connectionSlug === 'pi-fixture')
      await second.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', reverted.policyVersion, rotatedOffer.acknowledgementToken)
      expect((await second.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any).providers.find((p: any) => p.connectionSlug === 'pi-fixture').acknowledged).toBe(true)
      await getCredentialManager().setLlmApiKey('pi-fixture', 'rotated-synthetic-key')
      expect((await second.invoke(RPC_CHANNELS.privacy.GET_WORKSPACE_POLICY, workspace.id) as any).providers.find((p: any) => p.connectionSlug === 'pi-fixture').acknowledged).toBe(false)
      await expect(second.invoke(RPC_CHANNELS.privacy.ACKNOWLEDGE_PROVIDER, workspace.id, 'pi-fixture', reverted.policyVersion, rotatedOffer.acknowledgementToken)).rejects.toThrow()
    } finally {
      first.destroy(); second?.destroy(); await server.close()
    }
  }, 20000)
}
