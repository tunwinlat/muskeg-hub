import { expect, mock, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { childProtocolConnection } from './transport.ts'
import type { WindowsNativeLaunchCapability } from './windows-lifecycle.ts'
import type { NativeWorkspaceAuthority } from './types.ts'

// Isolated QA fixture: module replacement is test-only, with no shipped switch.
test('host capability drives Windows status, login and turn through service', async () => {
  const platform = process.platform
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  const signedIn = { muse: false, antigravity: false }
  let sequence = 0, turnPrivate: readonly string[] = []
  const capability: WindowsNativeLaunchCapability = {
    permits: () => true,
    authorize(provider, kind, authority, privateFolders, requestedCwd) { if (kind === 'turn') turnPrivate = privateFolders; return { provider, kind, workspaceId: authority.workspaceId,
      attachmentId: authority.attachmentId, profileId: 'profile', operationId: String(++sequence), hostSessionId: 'host', requestedCwd, policyGeneration: authority.policyGeneration, cwd: 'C:\\synthetic\\workspace' } },
    async launch(binding) {
      const acp = binding.provider === 'antigravity'
      const mode = binding.kind === 'turn' ? (acp ? 'acp-turn' : 'synthetic-turn') : binding.kind === 'login' ? (acp ? 'acp-login' : 'device-success') : signedIn[binding.provider] ? 'connected' : (acp ? 'acp-status' : 'signed-out')
      const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), acp ? 'acp' : 'msp', mode], { env: {}, stdio: 'pipe' })
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
      return { binding, protocol: childProtocolConnection(child), revoke() { child.stdin.end(); child.kill() },
        async retire() { await closed; if (binding.kind === 'login') signedIn[binding.provider] = true; return { ...binding, kindOfRetirement: 'Drained' } } }
    },
  }
  class UnsupportedHost extends Error {}
  class MissingRuntime extends Error {}
  mock.module('./setup-host.ts', () => ({ windowsNativeCapability: () => capability, UnsupportedHost, MissingRuntime,
    supportsIsolation: () => false, supportsManagedIsolation: () => false, remoteAntigravityRuntime: () => undefined,
    nativeArtifact: () => undefined, nativePayloadFetch: undefined, findExternalRuntime: () => { throw new MissingRuntime() },
    retire: () => {}, startNative: () => {}, startConfinedSetup: () => {}, startManagedProbe: () => {},
    startRemoteAntigravityLogin: () => {}, probeManagedNative: () => {},
  }))
  try {
    const { nativeSetup, nativeTurn } = await import('./service.ts')
    const authority: NativeWorkspaceAuthority = { workspaceId: 'workspace', workspaceRoot: 'trusted-root', attachmentId: 'attachment', policyGeneration: 'policy',
      signal: new AbortController().signal, isCurrent: () => true }
    expect((await nativeSetup('muse', 'status', 'owner', undefined, authority)).state).toBe('signed-out')
    const login = await nativeSetup('muse', 'login', 'owner', { loginMode: 'device' }, authority)
    expect(login.state).toBe('pending')
    let status = login
    for (let i = 0; i < 100 && status.state === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      status = await nativeSetup('muse', 'poll', 'owner', { loginId: login.loginId }, authority)
    }
    expect(status.state).toBe('connected')
    const events: string[] = []
    await nativeTurn('muse', { cwd: 'untrusted-path-not-used', authority, privateFolders: ['private-folder'], model: 'synthetic-model', prompt: 'hello',
      signal: new AbortController().signal, permissionMode: 'allow-all', approve: async () => false,
      onSession: () => {}, onEvent: event => { if (event.type === 'text_complete') events.push(event.text) } })
    expect(events).toEqual(['synthetic reply'])
    expect(turnPrivate).toEqual(['private-folder'])
    const beforeResume = sequence
    const resumed = await nativeTurn('muse', { cwd: 'untrusted-path-not-used', authority, model: 'synthetic-model', prompt: 'hello',
      sessionId: 'saved', signal: new AbortController().signal, permissionMode: 'allow-all', approve: async () => false,
      onSession: () => {}, onEvent: () => {} }).catch(() => 'refused')
    expect(resumed).toBe('refused')
    expect(sequence).toBe(beforeResume)
    expect((await nativeSetup('antigravity', 'status', 'owner', undefined, authority)).state).toBe('signed-out')
    const acpLogin = await nativeSetup('antigravity', 'login', 'owner', { loginMode: 'interactive' }, authority)
    expect(acpLogin.state).toBe('pending')
    let acpStatus = acpLogin
    for (let i = 0; i < 100 && acpStatus.state === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      acpStatus = await nativeSetup('antigravity', 'poll', 'owner', { loginId: acpLogin.loginId }, authority)
    }
    expect(acpStatus.state).toBe('connected')
    const acpEvents: string[] = []
    await nativeTurn('antigravity', { cwd: 'untrusted-path-not-used', authority, model: 'synthetic-model', prompt: 'hello',
      signal: new AbortController().signal, permissionMode: 'allow-all', approve: async () => false,
      onSession: () => {}, onEvent: event => { if (event.type === 'text_complete') acpEvents.push(event.text) } })
    expect(acpEvents).toEqual(['synthetic acp reply'])
    const { NativeAgent } = await import('../native-agent.ts')
    let hookSignal: AbortSignal | undefined, passedSignal: AbortSignal | undefined, passedAttachment: string | undefined
    const agent = new NativeAgent({ provider: 'anthropic', isHeadless: true,
      workspace: { id: 'workspace', slug: 'test', name: 'Test', rootPath: '/test', createdAt: 0 },
      getNativeTurnAuthority: signal => { hookSignal = signal; return { ...authority, signal } },
    }, 'muse', async (_provider, turn) => { passedSignal = turn.signal; passedAttachment = turn.authority?.attachmentId })
    agent.setPermissionMode('allow-all')
    for await (const _event of agent.chat('hello')) { /* drain */ }
    expect(passedSignal).toBe(hookSignal)
    expect(passedAttachment).toBe('attachment')
    agent.destroy()
  } finally { Object.defineProperty(process, 'platform', { value: platform, configurable: true }) }
}, 10_000)
