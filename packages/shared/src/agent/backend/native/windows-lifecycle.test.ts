import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { antigravity } from './antigravity.ts'
import { muse } from './muse.ts'
import { childProtocolConnection } from './transport.ts'
import { beginWindowsNativeScopeChange, getWindowsNativeScopePolicy } from '../../../config/windows-native-scope.ts'
import { guardedNativeApproval, runWindowsNative, type WindowsNativeLaunchCapability, type WindowsNativeOwnedProcess } from './windows-lifecycle.ts'
import type { NativeWorkspaceAuthority } from './types.ts'

const authority = (workspaceId: string): NativeWorkspaceAuthority => ({
  workspaceId, workspaceRoot: 'trusted-root', attachmentId: 'attachment', policyGeneration: 'policy', signal: new AbortController().signal, isCurrent: () => true,
})

for (const provider of ['antigravity', 'muse'] as const) {
  test(`${provider} status and model discovery use owned broker lifecycle`, async () => {
    const owner = authority(`workspace-${provider}`)
    let revoked = false, retired = false
    const cap: WindowsNativeLaunchCapability = {
      permits(_provider, kind) { return kind === 'status' },
      authorize(selected, kind, incoming, _privateFolders, requestedCwd) {
        return { provider: selected, kind, workspaceId: incoming.workspaceId, attachmentId: incoming.attachmentId,
          profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd, policyGeneration: incoming.policyGeneration, cwd: 'C:\\synthetic\\workspace' }
      },
      async launch(binding) {
        const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'),
          binding.provider === 'muse' ? 'msp' : 'acp'], { env: {}, stdio: 'pipe' })
        const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
        return { binding, protocol: childProtocolConnection(child),
          revoke() { revoked = true; child.stdin.end(); child.kill() },
          async retire() { await closed; retired = true; return { ...binding, kindOfRetirement: 'Drained' } },
        }
      },
    }
    const result = await runWindowsNative(cap, provider, 'status', owner, new AbortController().signal,
      rpc => (provider === 'muse' ? muse : antigravity).status(rpc))
    expect(result.state).toBe('connected')
    expect(result.models?.[0]?.id).toBe('synthetic-model')
    expect(revoked && retired).toBe(true)
  })
}

test('unavailable operation is refused before launch', async () => {
  let launched = false
  const cap: WindowsNativeLaunchCapability = { permits: () => false, authorize: () => undefined, async launch() { launched = true; throw new Error('unexpected') } }
  expect(await runWindowsNative(cap, 'muse', 'login', authority('refused'), new AbortController().signal, async () => 1).catch(() => null)).toBeNull()
  expect(launched).toBe(false)
})

test('grant must bind the requested cwd and current policy before launch', async () => {
  const owner = authority('wrong-scope')
  let launched = false
  const cap: WindowsNativeLaunchCapability = { permits: () => true,
    authorize: () => ({ provider: 'muse', kind: 'turn', workspaceId: owner.workspaceId,
      attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host',
      requestedCwd: 'wrong', policyGeneration: 'old-policy', cwd: 'scope' }),
    async launch() { launched = true; throw new Error('unexpected') },
  }
  expect(await runWindowsNative(cap, 'muse', 'turn', owner, new AbortController().signal, async () => 1,
    [], 'requested').catch(() => null)).toBeNull()
  expect(launched).toBe(false)
})

test('policy changes during authorization refuse launch', async () => {
  const owner = { ...authority('changed-policy') }
  let launched = false
  const cap: WindowsNativeLaunchCapability = { permits: () => true,
    authorize: () => {
      const grant = { provider: 'muse' as const, kind: 'status' as const, workspaceId: owner.workspaceId,
        attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host',
        requestedCwd: 'trusted-root', policyGeneration: owner.policyGeneration, cwd: 'scope' }
      owner.policyGeneration = 'changed'
      return grant
    },
    async launch() { launched = true; throw new Error('unexpected') },
  }
  expect(await runWindowsNative(cap, 'muse', 'status', owner, new AbortController().signal, async () => 1).catch(() => null)).toBeNull()
  expect(launched).toBe(false)
})

test('approval is denied if authority expires while the prompt is open', async () => {
  let live = true, finish!: (value: boolean) => void
  const pending = guardedNativeApproval(() => live, () => new Promise(resolve => { finish = resolve }))
  live = false
  finish(true)
  expect(await pending).toBe(false)
  let prompted = false
  expect(await guardedNativeApproval(() => false, async () => { prompted = true; return true })).toBe(false)
  expect(prompted).toBe(false)
})

test('unexpected launch rejection retains the workspace fence', async () => {
  const owner = authority('failed-launch')
  const grant = { provider: 'muse' as const, kind: 'status' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  let launched = 0, quarantined = 0
  const cap: WindowsNativeLaunchCapability = { permits: () => true, authorize: () => grant,
    async launch() { launched++; throw new Error('unknown launch outcome') } }
  expect(await runWindowsNative(cap, 'muse', 'status', owner, new AbortController().signal, async () => 1,
    [], owner.workspaceRoot, () => { quarantined++ }).catch(() => null)).toBeNull()
  expect(await runWindowsNative(cap, 'muse', 'status', owner, new AbortController().signal, async () => 1).catch(() => null)).toBeNull()
  expect(launched).toBe(1)
  expect(quarantined).toBe(1)
})

test('cancelled launch retires a late process without admitting its protocol or clearing quarantine', async () => {
  const owner = authority('cancelled-launch')
  const controller = new AbortController()
  const grant = { provider: 'muse' as const, kind: 'status' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host',
    requestedCwd: owner.workspaceRoot, policyGeneration: owner.policyGeneration, cwd: 'scope' }
  const started = Promise.withResolvers<AbortSignal>()
  const reply = Promise.withResolvers<WindowsNativeOwnedProcess>()
  const retired = Promise.withResolvers<void>()
  let ranProtocol = false
  let revoked = false
  const capability: WindowsNativeLaunchCapability = {
    permits: () => true, authorize: () => grant,
    async launch(_binding, _authority, signal) { started.resolve(signal); return reply.promise },
  }
  const pending = runWindowsNative(capability, 'muse', 'status', owner, controller.signal,
    async () => { ranProtocol = true })
  const launchSignal = await started.promise
  controller.abort()
  await expect(pending).rejects.toThrow('launch outcome quarantined')
  expect(launchSignal.aborted).toBe(true)
  reply.resolve({ binding: grant, protocol: null as never, revoke() { revoked = true },
    async retire() { retired.resolve(); return { ...grant, kindOfRetirement: 'Drained' } } })
  await retired.promise
  expect(revoked).toBe(true)
  expect(ranProtocol).toBe(false)
  await expect(runWindowsNative(capability, 'muse', 'status', owner, new AbortController().signal,
    async () => {})).rejects.toThrow('scope unavailable')
})

test.skipIf(process.platform !== 'win32')('a policy change and revert revokes authority during launch and while running', async () => {
  for (const phase of ['launch', 'protocol'] as const) {
    const policy = getWindowsNativeScopePolicy()!
    const owner = { ...authority(`policy-${phase}`), policyGeneration: policy.generation, signal: policy.signal }
    const grant = { provider: 'antigravity' as const, kind: 'turn' as const, workspaceId: owner.workspaceId,
      attachmentId: owner.attachmentId, profileId: 'profile', operationId: phase, hostSessionId: 'host',
      requestedCwd: owner.workspaceRoot, policyGeneration: policy.generation, cwd: 'scope' }
    const ready = Promise.withResolvers<void>()
    const launch = Promise.withResolvers<WindowsNativeOwnedProcess>()
    const retired = Promise.withResolvers<void>()
    let revoked = false
    const ownedProcess: WindowsNativeOwnedProcess = { binding: grant,
      protocol: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), closed: new Promise(() => {}) },
      revoke() { revoked = true }, async retire() { retired.resolve(); return { ...grant, kindOfRetirement: 'Drained' } } }
    const capability: WindowsNativeLaunchCapability = {
      permits: () => true, authorize: () => grant,
      async launch() {
        if (phase === 'launch') { ready.resolve(); return launch.promise }
        return ownedProcess
      },
    }
    const outcome = runWindowsNative(capability, 'antigravity', 'turn', owner, new AbortController().signal, async () => {
      ready.resolve()
      return new Promise<never>(() => {})
    }).then(() => 'complete', error => error.message)
    try {
      await ready.promise
      for (const _step of ['change', 'revert']) {
        const finish = beginWindowsNativeScopeChange()
        try {
          expect(getWindowsNativeScopePolicy()).toBeUndefined()
          expect(policy.signal.aborted).toBe(true)
        } finally { finish?.() }
      }
      expect(getWindowsNativeScopePolicy()?.generation).not.toBe(policy.generation)
      expect(await outcome).toBe(phase === 'launch' ? 'Native launch outcome quarantined' : 'Native authority expired')
    } finally {
      launch.resolve(ownedProcess)
      await retired.promise
    }
    expect(revoked).toBe(true)
  }
})

test('authority loss forces immediate revoke without login cancellation grace', async () => {
  const owner = { ...authority('lost-authority') }
  let live = true, entered!: () => void, stopped!: () => void
  owner.isCurrent = () => live
  const grant = { provider: 'muse' as const, kind: 'login' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  const ready = new Promise<void>(resolve => { entered = resolve })
  const revoked = new Promise<void>(resolve => { stopped = resolve })
  const cap: WindowsNativeLaunchCapability = { permits: () => true, authorize: () => grant,
    async launch() { return { binding: grant, protocol: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), closed: new Promise(() => {}) },
      revoke() { stopped() }, async retire() { return { ...grant, kindOfRetirement: 'Drained' } } } },
  }
  const pending = runWindowsNative(cap, 'muse', 'login', owner, new AbortController().signal,
    async () => { entered(); return await new Promise<never>(() => {}) }).catch(() => null)
  await ready
  live = false
  expect(await Promise.race([revoked.then(() => 'revoked'), new Promise(resolve => setTimeout(() => resolve('late'), 1000))])).toBe('revoked')
  expect(await pending).toBeNull()
})

test('malformed protocol is revoked and retired after binding validation', async () => {
  let revoked = false, retired = false
  const owner = authority('malformed-stream')
  const grant = { provider: 'muse' as const, kind: 'status' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  const cap: WindowsNativeLaunchCapability = {
    permits: () => true, authorize: () => grant,
    async launch() { return { binding: grant, protocol: null as never, revoke() { revoked = true },
      async retire() { retired = true; return { ...grant, kindOfRetirement: 'Drained' } } } },
  }
  expect(await runWindowsNative(cap, 'muse', 'status', owner, new AbortController().signal, async () => 1).catch(() => null)).toBeNull()
  expect(revoked && retired).toBe(true)
})

test('turn cancellation allows a bounded protocol interrupt before revoke', async () => {
  const owner = authority('cancel-turn'), controller = new AbortController()
  const grant = { provider: 'muse' as const, kind: 'turn' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let received = '', revoked = false, entered!: () => void
  stdin.on('data', data => { received += data.toString() })
  const ready = new Promise<void>(resolve => { entered = resolve })
  const cap: WindowsNativeLaunchCapability = {
    permits: () => true, authorize: () => grant,
    async launch() { return { binding: grant, protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
      revoke() { revoked = true }, async retire() { return { ...grant, kindOfRetirement: 'Drained' } } } },
  }
  const pending = runWindowsNative(cap, 'muse', 'turn', owner, controller.signal, async rpc => {
    controller.signal.addEventListener('abort', () => rpc.notify('turn/interrupt', {}), { once: true })
    entered()
    return await new Promise<never>(() => {})
  }).catch(() => null)
  await ready
  controller.abort()
  expect(revoked).toBe(false)
  await pending
  expect(received).toContain('turn/interrupt')
  expect(revoked).toBe(true)
})

test('wrong host-session binding retires but keeps the scope fenced', async () => {
  const owner = authority('wrong-host')
  const grant = { provider: 'muse' as const, kind: 'status' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'expected-host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  let retired = false, launches = 0
  const cap: WindowsNativeLaunchCapability = {
    permits: () => true, authorize: () => grant,
    async launch() { launches++; return { binding: { ...grant, hostSessionId: 'wrong-host' }, protocol: null as never,
      revoke() {}, async retire() { retired = true; return { ...grant, kindOfRetirement: 'Drained' } } } },
  }
  expect(await runWindowsNative(cap, 'muse', 'status', owner, new AbortController().signal, async () => 1).catch(() => null)).toBeNull()
  expect(retired).toBe(true)
  expect(await runWindowsNative(cap, 'muse', 'status', owner, new AbortController().signal, async () => 1).catch(() => null)).toBeNull()
  expect(launches).toBe(1)
})

test('binding accessor failure revokes and attempts retirement', async () => {
  const owner = authority('broken-binding')
  const grant = { provider: 'antigravity' as const, kind: 'status' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  let revoked = false, retired = false, quarantined = false
  const cap: WindowsNativeLaunchCapability = { permits: () => true, authorize: () => grant,
    async launch() { return { get binding(): typeof grant { throw new Error('bad binding') }, protocol: null as never,
      revoke() { revoked = true }, async retire() { retired = true; return { ...grant, kindOfRetirement: 'Drained' } } } },
  }
  expect(await runWindowsNative(cap, 'antigravity', 'status', owner, new AbortController().signal, async () => 1,
    [], owner.workspaceRoot, () => { quarantined = true }).catch(() => null)).toBeNull()
  expect(revoked && retired).toBe(true)
  expect(quarantined).toBe(true)
})

test('changed authority suppresses an otherwise successful result', async () => {
  const owner = { ...authority('changed-authority') }
  const grant = { provider: 'muse' as const, kind: 'status' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  let finish!: () => void, entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const cap: WindowsNativeLaunchCapability = { permits: () => true, authorize: () => grant,
    async launch() { return { binding: grant, protocol: { stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: new PassThrough(), closed: new Promise(() => {}) }, revoke() {},
      async retire() { return { ...grant, kindOfRetirement: 'Drained' } } } },
  }
  const pending = runWindowsNative(cap, 'muse', 'status', owner, new AbortController().signal,
    async () => { entered(); await new Promise<void>(resolve => { finish = resolve }); return 'stale' }).catch(() => null)
  await ready
  owner.attachmentId = 'changed'
  finish()
  expect(await pending).toBeNull()
})

test('device login cancellation sends adapter cancel before hard revoke', async () => {
  const owner = authority('cancel-login'), controller = new AbortController()
  const grant = { provider: 'muse' as const, kind: 'login' as const, workspaceId: owner.workspaceId,
    attachmentId: owner.attachmentId, profileId: 'profile', operationId: 'operation', hostSessionId: 'host', requestedCwd: 'trusted-root', policyGeneration: 'policy', cwd: 'scope' }
  let entered!: () => void, transcript = ''
  const ready = new Promise<void>(resolve => { entered = resolve })
  const cap: WindowsNativeLaunchCapability = { permits: () => true, authorize: () => grant,
    async launch() {
      const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), 'msp', 'delayed-login'], { env: {}, stdio: 'pipe' })
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
      child.stderr.on('data', data => { transcript += data.toString(); if (transcript.includes('waiting\n')) entered() })
      return { binding: grant, protocol: childProtocolConnection(child), revoke() { child.stdin.end(); child.kill() },
        async retire() { await closed; return { ...grant, kindOfRetirement: 'Drained' } } }
    },
  }
  const pending = runWindowsNative(cap, 'muse', 'login', owner, controller.signal,
    rpc => muse.login(rpc, () => {}, controller.signal)).catch(() => null)
  await ready
  controller.abort()
  await pending
  expect(transcript).toContain('cancelled\n')
}, 10_000)
