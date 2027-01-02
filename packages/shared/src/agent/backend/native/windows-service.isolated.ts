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
  let holdTurn: { entered: () => void; transcript: string } | undefined
  const capability: WindowsNativeLaunchCapability = {
    permits: () => true,
    authorize(provider, kind, authority, privateFolders, requestedCwd) { if (kind === 'turn') turnPrivate = privateFolders; return { provider, kind, workspaceId: authority.workspaceId,
      attachmentId: authority.attachmentId, profileId: 'profile', operationId: String(++sequence), hostSessionId: 'host', requestedCwd, policyGeneration: authority.policyGeneration, cwd: 'C:\\synthetic\\workspace' } },
    async launch(binding) {
      const acp = binding.provider === 'antigravity'
      const held = binding.kind === 'turn' ? holdTurn : undefined
      const mode = binding.kind === 'turn' ? (held ? 'held-turn' : acp ? 'acp-turn' : 'synthetic-turn')
        : binding.kind === 'login' ? (acp ? 'acp-login' : 'device-success')
        : binding.workspaceId === 'workspace' && signedIn[binding.provider]
          ? (acp ? 'acp-connected' : 'connected') : (acp ? 'acp-status' : 'signed-out')
      const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), acp ? 'acp' : 'msp', mode], { env: {}, stdio: 'pipe' })
      if (held) child.stderr.on('data', bytes => {
        held.transcript += bytes.toString()
        if (held.transcript.includes('turn-waiting\n')) held.entered()
      })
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
    const { nativeSetup, nativeTurn, isWindowsNativeLoginBusy } = await import('./service.ts')
    const admitted: string[] = []
    const lifecycle = { onWindowsNativeLoginAccepted: (provider: string) => { expect(isWindowsNativeLoginBusy(provider as 'muse' | 'antigravity')).toBe(true); admitted.push(provider) } }
    const authority: NativeWorkspaceAuthority = { workspaceId: 'workspace', workspaceRoot: 'trusted-root', attachmentId: 'attachment', policyGeneration: 'policy',
      signal: new AbortController().signal, isCurrent: () => true }
    expect((await nativeSetup('muse', 'status', 'owner', undefined, authority)).state).toBe('signed-out')
    const login = await nativeSetup('muse', 'login', 'owner', { loginMode: 'device' }, authority, lifecycle)
    expect(login.state).toBe('pending')
    expect(isWindowsNativeLoginBusy('muse')).toBe(true)
    expect((await nativeSetup('muse', 'login', 'owner', { loginMode: 'device' }, authority, lifecycle)).state).toBe('error')
    let status = login
    for (let i = 0; i < 100 && status.state === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      status = await nativeSetup('muse', 'poll', 'owner', { loginId: login.loginId }, authority)
    }
    expect(status.state).toBe('connected')
    expect(isWindowsNativeLoginBusy('muse')).toBe(false)
    expect(status.models?.map(model => model.id)).toContain('synthetic-model')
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
    const acpLogin = await nativeSetup('antigravity', 'login', 'owner', { loginMode: 'interactive' }, authority, lifecycle)
    expect(acpLogin.state).toBe('pending')
    let acpStatus = acpLogin
    for (let i = 0; i < 100 && acpStatus.state === 'pending'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      acpStatus = await nativeSetup('antigravity', 'poll', 'owner', { loginId: acpLogin.loginId }, authority)
    }
    expect(acpStatus.state).toBe('connected')
    expect(isWindowsNativeLoginBusy('antigravity')).toBe(false)
    expect(admitted).toEqual(['muse', 'antigravity'])
    expect(acpStatus.models?.map(model => model.id)).toContain('selected-model')
    const acpEvents: string[] = []
    await nativeTurn('antigravity', { cwd: 'C:\\requested\\project', authority, model: 'selected-model', prompt: 'hello',
      signal: new AbortController().signal, permissionMode: 'allow-all', approve: async () => false,
      onSession: () => {}, onEvent: event => { if (event.type === 'text_complete') acpEvents.push(event.text) } })
    expect(acpEvents).toEqual(['synthetic acp reply'])
    for (const provider of ['muse', 'antigravity'] as const) {
      const ready = Promise.withResolvers<void>()
      const held = { entered: ready.resolve, transcript: '' }
      holdTurn = held
      const stop = new AbortController()
      const events: string[] = []
      const pending = nativeTurn(provider, { cwd: 'C:\\requested\\project', authority, model: 'synthetic-model', prompt: 'hold',
        signal: stop.signal, permissionMode: 'allow-all', approve: async () => false,
        onSession: () => {}, onEvent: event => { if (event.type === 'text_complete') events.push(event.text) } })
        .then(() => 'complete', () => 'refused')
      try {
        await Promise.race([ready.promise, pending.then(() => { throw new Error('The turn ended before Stop') })])
        const other = { ...authority, workspaceId: 'other-workspace', attachmentId: 'other-attachment' }
        expect((await nativeSetup(provider, 'status', 'other-owner', undefined, other)).state).toBe('signed-out')
        expect(held.transcript).not.toContain('turn-cancelled')
        stop.abort()
        expect(await pending).toBe('refused')
        expect(held.transcript).toContain('turn-cancelled')
        expect(events).toEqual([])
      } finally {
        stop.abort()
        await pending
        holdTurn = undefined
      }
    }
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
