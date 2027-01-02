import { afterAll, expect, mock, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WindowsDirectRuntimeGrant } from '../windows-direct/runtime.ts'
import type { NativeProvider, NativeTurn, NativeWorkspaceAuthority } from './types.ts'

const platform = process.platform
const root = realpathSync(mkdtempSync(join(tmpdir(), 'windows-direct-vendor-qa-')))
writeFileSync(join(root, 'fixture.txt'), 'synthetic workspace file')
const script = fileURLToPath(new URL('./fixtures/windows-direct-runtime.ts', import.meta.url))
let launches = 0
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
const trust = await import('../windows-direct/trust.ts')
let approvalId = '11111111-1111-4111-8111-111111111111'
let prepareGate: Promise<void> | undefined
let prepareEntered: (() => void) | undefined
let holdChildExit = false
trust.bindWindowsDirectTrustStore({
  snapshot(provider) { return { executable: `C:\\fixture\\${provider === 'antigravity' ? 'agy' : provider}.exe`, digest: 'a'.repeat(64), approvalId } },
  async read(provider) { return this.snapshot(provider) },
  isCurrent(_provider, record) { return record.approvalId === approvalId },
})
mock.module('../windows-direct/runtime.ts', () => ({
  async prepareWindowsDirectRuntime(grant: WindowsDirectRuntimeGrant, provider: WindowsDirectRuntimeGrant['provider'],
    operation: WindowsDirectRuntimeGrant['operation'], cwd: string, signal: AbortSignal) {
    expect(grant.provider).toBe(provider)
    expect(grant.operation).toBe(operation)
    prepareEntered?.()
    if (prepareGate) await prepareGate
    signal.throwIfAborted()
    if (!grant.isCurrent()) throw new Error('Fixture authority expired')
    const accountCwd = operation !== 'turn' ? mkdtempSync(join(root, 'account-')) : undefined
    return {
      cwd: accountCwd ?? cwd ?? root,
      runtimeIdentity: 'fixture-executable',
      temporaryRoot: grant.privacy === 'standard-private' ? root : undefined,
      env: holdChildExit ? { FIXTURE_HOLD_EXIT: '1' } : {},
      dispose: async () => { if (accountCwd) rmdirSync(accountCwd) },
      isCurrent: () => !signal.aborted && grant.isCurrent(),
      command: (args: string[]) => {
        launches++
        return { executable: process.execPath, args: ['--no-env-file', script, provider, root, ...args] }
      },
    }
  },
}))
const { nativeSetup, nativeTurn, isWindowsDirectLoginBusy } = await import('./service.ts')
const lifecycle = { onWindowsDirectLoginAccepted: (_provider: NativeProvider) => {} }

afterAll(() => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  rmSync(root, { recursive: true })
})

const trace = (provider: NativeProvider) => {
  const path = join(root, provider + '.trace')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}
const authority = (
  provider: NativeProvider, operation: WindowsDirectRuntimeGrant['operation'],
  options: Partial<WindowsDirectRuntimeGrant> & { claimStandardFirstStart?: () => Promise<boolean> } = {},
): NativeWorkspaceAuthority => {
  const signal = options.signal ?? new AbortController().signal
  const base = { workspaceId: 'fixture-workspace', workspaceRoot: root, attachmentId: 'fixture-attachment',
    policyGeneration: 'fixture-revision', signal, isCurrent: () => !signal.aborted }
  return { ...base, windowsDirect: Object.freeze({ ...base, provider, operation, privacy: 'public', approvalIdentity: `${provider}:${approvalId}`,
    sessionId: operation === 'turn' ? provider + '-public-session' : undefined, ...options }) }
}
const wait = async <T>(observe: () => T | undefined): Promise<T> => {
  for (let i = 0; i < 225; i++) {
    const value = observe()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('Fixture condition timed out')
}
const turn = (owner: NativeWorkspaceAuthority, overrides: Partial<NativeTurn> = {}): NativeTurn => ({
  authority: owner, cwd: root, signal: new AbortController().signal, permissionMode: 'allow-all', onSession: () => {},
  onEvent: () => {}, approve: async () => false, prompt: 'fixture prompt', model: 'fixture-model', ...overrides,
})

test('direct vendor setup, scoped live resume, one-use approval and cancellation use real protocol children', async () => {
  for (const provider of ['antigravity', 'muse'] as const) {
    const account = authority(provider, 'status')
    const login = authority(provider, 'login')
    const owner = authority(provider, 'turn')
    const start = launches
    expect(await nativeSetup(provider, 'status', 'renderer-without-grant')).toEqual({ state: 'unsupported' })
    expect(await nativeSetup(provider, 'status', 'wrong-operation', undefined, login)).toEqual({ state: 'unsupported' })
    expect(launches).toBe(start)
    expect((await nativeSetup(provider, 'status', 'desktop', undefined, account)).state).toBe('signed-out')
    const entered = await nativeSetup(provider, 'login', 'desktop',
      { loginMode: provider === 'muse' ? 'device' : 'interactive' }, login, lifecycle)
    expect(entered).toMatchObject({ state: 'pending' })
    expect(entered.loginId).toBeDefined()
    const result = { status: entered, polling: false }
    await wait(() => {
      if (result.status.state !== 'pending') return true
      if (!result.polling) {
        result.polling = true
        void nativeSetup(provider, 'poll', 'desktop', { loginId: entered.loginId }, login)
          .then(status => { result.status = status })
          .finally(() => { result.polling = false })
      }
    })
    expect(result.status).toMatchObject({ state: 'connected', models: [{ id: 'fixture-model' }] })

    const replies: string[] = []
    let saved: string | undefined
    await nativeTurn(provider, turn(owner, {
      approve: async (_tool, input) => input.path === 'fixture.txt',
      onSession: reference => { saved = reference },
      onEvent: event => { if (event.type === 'text_complete') replies.push(event.text) },
    }))
    expect(saved).toMatch(/^windows-direct:/)
    expect(replies).toEqual(['fixture reply'])
    expect(trace(provider)).toContain('approval-allow')
    expect(trace(provider)).toContain('eof')

    const cross = authority(provider, 'turn', { sessionId: 'other-session' })
    const before = launches
    await expect(nativeTurn(provider, turn(cross, { sessionId: saved }))).rejects.toThrow()
    await expect(nativeTurn(provider, turn(owner, { sessionId: 'unverified-cold-id' }))).rejects.toThrow()
    await expect(nativeTurn(provider, turn(owner, { sessionId: 'windows-direct:unknown' }))).rejects.toThrow()
    expect(launches).toBe(before)
    await nativeTurn(provider, turn(owner, { sessionId: saved }))
    expect(trace(provider)).toContain('session/resume')
    expect(trace(provider)).toContain('approval-deny')
    let protectedPrompts = 0
    await nativeTurn(provider, turn(owner, { sessionId: saved, privateFolders: [root],
      approve: async () => { protectedPrompts++; return true } }))
    expect(protectedPrompts).toBe(0)

    const stop = new AbortController()
    const priorTrace = trace(provider)
    const inFlight = nativeTurn(provider, turn(owner, { sessionId: saved, signal: stop.signal, prompt: 'hold' }))
      .then(() => 'completed', () => 'cancelled')
    try {
      await wait(() => trace(provider).slice(priorTrace.length)
        .includes(provider === 'muse' ? 'turn/start' : 'session/prompt') ? true : undefined)
      stop.abort()
      expect(await inFlight).toBe('cancelled')
      expect(trace(provider).slice(priorTrace.length)).not.toContain('turn-interrupted')
    } finally { stop.abort(); await inFlight }

    const detached = new AbortController()
    const scoped = authority(provider, 'turn', { signal: detached.signal })
    const approval = Promise.withResolvers<boolean>()
    const called = Promise.withResolvers<void>()
    const beforeDetach = trace(provider)
    const revocable = nativeTurn(provider, turn(scoped, {
      sessionId: saved, approve: () => { called.resolve(); return approval.promise },
    })).then(() => 'completed', () => 'revoked')
    try {
      await Promise.race([called.promise, revocable.then(() => { throw new Error('No fixture approval arrived') })])
      detached.abort()
      approval.resolve(true)
      expect(await revocable).toBe('revoked')
      expect(trace(provider).slice(beforeDetach.length)).not.toContain('approval-allow')
    } finally { detached.abort(); approval.resolve(false); await revocable }
  }
}, 20_000)

test('Standard Antigravity rejects malformed or Public-bound native IDs before a prompt', async () => {
  const provider = 'antigravity'
  const override = join(root, 'antigravity-session-id')
  writeFileSync(join(root, provider + '-signed-in'), '')
  try {
    writeFileSync(override, 'fixture-public-bound-id')
    const publicOwner = authority(provider, 'turn', { sessionId: 'public-bound-owner' })
    await nativeTurn(provider, turn(publicOwner))
    for (const [name, id] of [
      ['public-bound', 'fixture-public-bound-id'],
      ['control', 'invalid\u0001id'],
      ['too-long', 'x'.repeat(1025)],
    ] as const) {
      writeFileSync(override, id)
      const owner = authority(provider, 'turn', { sessionId: 'fresh-' + name, privacy: 'standard-private',
        claimStandardFirstStart: async () => true })
      const before = trace(provider)
      await expect(nativeTurn(provider, turn(owner))).rejects.toThrow()
      const observed = trace(provider).slice(before.length)
      expect(observed).toContain('session/new')
      expect(observed).not.toContain('session/prompt')
    }
  } finally { writeFileSync(override, '') }
})

test('Standard refuses an unconfirmed legacy model switch before the prompt', async () => {
  const flag = join(root, 'legacy-model-switch')
  writeFileSync(flag, 'enabled')
  const provider = 'antigravity'
  const owner = authority(provider, 'turn', { sessionId: 'legacy-switch', privacy: 'standard-private',
    claimStandardFirstStart: async () => true })
  const prior = trace(provider)
  try {
    await expect(nativeTurn(provider, turn(owner))).rejects.toThrow()
    const observed = trace(provider).slice(prior.length)
    expect(observed).toContain('session/new')
    expect(observed).toContain('session/set_model')
    expect(observed).not.toContain('session/prompt')
  } finally { writeFileSync(flag, 'disabled') }
})

test('same executable reapproval during preparation cannot launch under the captured approval', async () => {
  const owner = authority('muse', 'status')
  const before = launches
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  prepareGate = resume.promise
  prepareEntered = entered.resolve
  try {
    const pending = nativeSetup('muse', 'status', 'desktop', undefined, owner)
    await entered.promise
    approvalId = '22222222-2222-4222-8222-222222222222'
    resume.resolve()
    expect((await pending).state).not.toBe('connected')
    expect(launches).toBe(before)
  } finally {
    approvalId = '11111111-1111-4111-8111-111111111111'
    prepareGate = undefined
    prepareEntered = undefined
    resume.resolve()
  }
})

test('login controls reject a replacement attachment signal with the same IDs', async () => {
  const owner = authority('antigravity', 'login')
  const replacement = authority('antigravity', 'login')
  const started = await nativeSetup('antigravity', 'login', 'desktop', { loginMode: 'interactive' }, owner, lifecycle)
  expect(started.state).toBe('pending')
  expect(await nativeSetup('antigravity', 'poll', 'desktop', { loginId: started.loginId }, replacement)).toEqual({ state: 'expired' })
  expect(await nativeSetup('antigravity', 'cancel', 'desktop', { loginId: started.loginId }, replacement)).toEqual({ state: 'expired' })
  await nativeSetup('antigravity', 'cancel', 'desktop', { loginId: started.loginId }, owner)
  await wait(() => !isWindowsDirectLoginBusy('antigravity') ? true : undefined)
}, 10_000)

test('direct login busy survives cancellation until an owned child actually closes', async () => {
  const provider = 'muse'
  const login = authority(provider, 'login')
  const prior = trace(provider)
  holdChildExit = true
  try {
    const started = await nativeSetup(provider, 'login', 'owner', { loginMode: 'device' }, login, lifecycle)
    expect(started.state).toBe('pending')
    await wait(() => trace(provider).slice(prior.length).includes('eof') ? true : undefined)
    expect((await nativeSetup(provider, 'cancel', 'owner', { loginId: started.loginId }, login)).state).toBe('cancelled')
    expect(isWindowsDirectLoginBusy(provider)).toBe(true)
    await wait(() => !isWindowsDirectLoginBusy(provider) ? true : undefined)
  } finally { holdChildExit = false }
}, 10_000)

test('accepted direct login rotates once and remains busy through cancellation and preparation drain', async () => {
  for (const provider of ['muse', 'antigravity'] as const) {
    const login = authority(provider, 'login')
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
    let changes = 0
    prepareGate = resume.promise
    prepareEntered = entered.resolve
    const hooks = { onWindowsNativeLoginAccepted(p: NativeProvider) { expect(p).toBe(provider); expect(isWindowsDirectLoginBusy(p)).toBe(true); changes++ } }
    try {
      const mode = { loginMode: provider === 'muse' ? 'device' as const : 'interactive' as const }
      expect((await nativeSetup(provider, 'login', 'owner', mode, login)).state).toBe('unsupported')
      const started = await nativeSetup(provider, 'login', 'owner', mode, login, hooks)
      expect(started.state).toBe('pending')
      await entered.promise
      expect(isWindowsDirectLoginBusy(provider)).toBe(true)
      expect((await nativeSetup(provider, 'login', 'owner', mode, login, hooks)).state).toBe('error')
      expect(changes).toBe(1)
      expect((await nativeSetup(provider, 'poll', 'owner', { loginId: started.loginId }, login)).state).toBe('pending')
      expect((await nativeSetup(provider, 'cancel', 'owner', { loginId: started.loginId }, login)).state).toBe('cancelled')
      expect(isWindowsDirectLoginBusy(provider)).toBe(true)
      resume.resolve()
      await wait(() => !isWindowsDirectLoginBusy(provider) ? true : undefined)
      expect(changes).toBe(1)
    } finally { resume.resolve(); prepareGate = undefined; prepareEntered = undefined }
  }
}, 10_000)

test('a failing internal login admission callback refuses before launching', async () => {
  const before = launches
  const owner = authority('muse', 'login')
  const result = await nativeSetup('muse', 'login', 'owner', { loginMode: 'device' }, owner,
    { onWindowsDirectLoginAccepted() { throw new Error('synthetic failure') } })
  expect(result.state).toBe('error')
  expect(isWindowsDirectLoginBusy('muse')).toBe(false)
  expect(launches).toBe(before)
})

test('Standard revocation prevents a pending approval from writing to either child', async () => {
  for (const provider of ['muse', 'antigravity'] as const) {
    writeFileSync(join(root, provider + '-signed-in'), '')
    const signal = new AbortController()
    const owner = authority(provider, 'turn', { sessionId: 'revoke-write-' + provider, privacy: 'standard-private',
      signal: signal.signal, claimStandardFirstStart: async () => true })
    const entered = Promise.withResolvers<void>()
    const decision = Promise.withResolvers<boolean>()
    const prior = trace(provider)
    const pending = nativeTurn(provider, turn(owner, { approve: () => { entered.resolve(); return decision.promise } }))
      .then(() => 'completed', () => 'revoked')
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('No approval request') })])
      signal.abort()
      decision.resolve(true)
      expect(await pending).toBe('revoked')
      expect(trace(provider).slice(prior.length)).not.toContain('approval-allow')
    } finally { signal.abort(); decision.resolve(false); await pending }
  }
}, 10_000)

test('Standard Private requires an acknowledged ephemeral Muse path and a one-shot host claim', async () => {
  const claim = (sessionId: string) => {
    let used = false
    return authority('muse', 'turn', { sessionId, privacy: 'standard-private',
      claimStandardFirstStart: async () => {
        if (used) return false
        used = true
        return true
      } })
  }
  const missing = authority('muse', 'turn', { sessionId: 'old-private', privacy: 'standard-private' })
  const before = launches
  await expect(nativeTurn('muse', turn(missing))).rejects.toThrow()
  expect(launches).toBe(before)

  const owner = claim('fresh-standard-private')
  const initialTrace = trace('muse')
  let marker: string | undefined
  await nativeTurn('muse', turn(owner, { onSession: reference => { marker = reference } }))
  expect(marker).toMatch(/^windows-ephemeral:/)
  expect(trace('muse').slice(initialTrace.length)).toContain('session/start')
  expect(trace('muse').slice(initialTrace.length)).toContain('turn/start')
  expect(trace('muse').slice(initialTrace.length)).not.toContain('session/resume')
  const after = launches
  await expect(nativeTurn('muse', turn(owner, { sessionId: marker }))).rejects.toThrow()
  await expect(nativeTurn('muse', turn(owner))).rejects.toThrow()
  expect(launches).toBe(after)

  const prior = trace('muse')
  writeFileSync(join(root, 'unexpected-journal'), '')
  await expect(nativeTurn('muse', turn(claim('unexpected-journal')))).rejects.toThrow()
  expect(trace('muse').slice(prior.length)).toContain('session/start')
  expect(trace('muse').slice(prior.length)).not.toContain('turn/start')
  const beforeUnscoped = trace('muse')
  writeFileSync(join(root, 'ignore-private-data-root'), '')
  await expect(nativeTurn('muse', turn(claim('unscoped-private')))).rejects.toThrow()
  expect(trace('muse').slice(beforeUnscoped.length)).not.toContain('session/start')
  const beforeNonEphemeral = trace('muse')
  writeFileSync(join(root, 'ignore-no-session-log'), '')
  await expect(nativeTurn('muse', turn(claim('unsupported-ephemeral')))).rejects.toThrow()
  expect(trace('muse').slice(beforeNonEphemeral.length)).not.toContain('session/start')
}, 10_000)

test('Standard Antigravity starts fresh with one claimed grant and never binds its vendor ID', async () => {
  let claims = 0
  const owner = authority('antigravity', 'turn', { sessionId: 'fresh-private', privacy: 'standard-private',
    claimStandardFirstStart: async () => ++claims === 1 })
  let saved: string | undefined
  const prior = trace('antigravity')
  await nativeTurn('antigravity', turn(owner, { onSession: id => { saved = id } }))
  const observed = trace('antigravity').slice(prior.length)
  expect(observed).toContain('session/new')
  expect(observed).toContain('session/prompt')
  expect(observed).toContain('ordinary-profile')
  expect(observed).not.toContain('session/resume')
  expect(saved).toBeUndefined()
  const after = launches
  await expect(nativeTurn('antigravity', turn(owner))).rejects.toThrow()
  await expect(nativeTurn('antigravity', turn(owner, { sessionId: 'windows-direct:foreign' }))).rejects.toThrow()
  expect(launches).toBe(after)
  expect(claims).toBe(2)
})

test('Standard grant revoked during claim cannot launch either vendor', async () => {
  for (const provider of ['muse', 'antigravity'] as const) {
    const signal = new AbortController()
    const owner = authority(provider, 'turn', { sessionId: 'revoked-' + provider, privacy: 'standard-private',
      signal: signal.signal, claimStandardFirstStart: async () => { signal.abort(); return true } })
    const before = launches
    await expect(nativeTurn(provider, turn(owner))).rejects.toThrow()
    expect(launches).toBe(before)
  }
})
