import { afterAll, expect, mock, test } from 'bun:test'
import { realpathSync } from 'node:fs'

const original = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
const executable = realpathSync(process.execPath)
let held = false, starts = 0, failClose = false
const states = new WeakMap<object, { ended: boolean; refs: number }>()
const usedRuntimes: unknown[] = []
let closed = Promise.withResolvers<void>()
let flow = Promise.withResolvers<'connected' | 'canceled'>()
const entering = Promise.withResolvers<void>()
mock.module('@craft-agent/shared/agent/codex', () => ({
  getNativeCodexHost: () => ({ executable, profileDir: '/fixture', pathDirs: [], disabledFeatures: [] }),
  tryBeginWindowsDirectCodexAccountOperation: () => {
    if (held) return undefined
    held = true
    const operation = {}
    states.set(operation, { ended: false, refs: 0 })
    return operation
  },
  endWindowsDirectCodexAccountOperation: (operation: object) => {
    const state = states.get(operation)!
    state.ended = true
    if (!state.refs) held = false
  },
  borrowWindowsDirectCodexAccountOperation: (operation: object) => {
    const state = states.get(operation)
    if (!state || state.ended) throw new Error('Invalid operation')
    state.refs++
    return {
      retainUntilExit(exited: Promise<void>) {
        state.refs++
        void exited.then(() => { if (--state.refs === 0 && state.ended) held = false })
      },
      end() { if (--state.refs === 0 && state.ended) held = false },
    }
  },
  tryAcquireWindowsDirectCodexLease: () => {
    if (held) return undefined
    held = true
    let released = false
    return () => { if (!released) { released = true; held = false } }
  },
  startCodexSessionClient: async (_host: unknown, _cwd: unknown, _handler: unknown, options: { windowsDirect?: unknown }) => {
    starts++
    usedRuntimes.push(options.windowsDirect)
    return { exited: closed.promise, close() {}, async closeAndWait() { if (failClose) throw new Error('uncertain'); await closed.promise },
      async request() { return { account: null } } }
  },
  startCodexDeviceLogin: async () => ({ userCode: 'SYNTHETIC', verificationUrl: 'https://example.com',
    completion: flow.promise, async cancel() { flow.resolve('canceled') } }),
  beginNativeCodexAuthChange: async () => ({ token: Symbol(), async closeOtherClients() {}, end() {} }),
}))
const { signInNativeCodex, signOutNativeCodex, cancelNativeCodexSignIn, getNativeCodexAccountStatus } = await import('./native-codex-account.ts')
const { tryBeginWindowsDirectCodexAccountOperation, endWindowsDirectCodexAccountOperation } = await import('@craft-agent/shared/agent/codex')
const runtime = { operation: 'account' as const, executable, cwd: '/fixture', signal: new AbortController().signal, isCurrent: () => true } as any
afterAll(() => { Object.defineProperty(process, 'platform', { value: original, configurable: true }) })

test('legacy Windows status shares direct exclusion and holds it through child exit', async () => {
  const other = tryBeginWindowsDirectCodexAccountOperation()!
  const before = starts
  expect((await getNativeCodexAccountStatus()).available).toBe(false)
  expect(starts).toBe(before)
  endWindowsDirectCodexAccountOperation(other)
  closed = Promise.withResolvers<void>()
  const status = getNativeCodexAccountStatus()
  while (starts === before) await new Promise(resolve => setImmediate(resolve))
  expect(held).toBe(true)
  expect(tryBeginWindowsDirectCodexAccountOperation()).toBeUndefined()
  closed.resolve()
  expect((await status).available).toBe(true)
  expect(held).toBe(false)
  starts = 0
  usedRuntimes.length = 0
  closed = Promise.withResolvers<void>()
})

test('Windows account login excludes logout through cancellation and confirmed close', async () => {
  const login = signInNativeCodex(() => entering.resolve(), { windowsDirect: runtime }).catch(error => error)
  await entering.promise
  expect(held).toBe(true)
  await expect(signOutNativeCodex({ windowsDirect: runtime })).rejects.toThrow('active')
  expect(starts).toBe(1)
  await cancelNativeCodexSignIn()
  await Promise.resolve()
  expect(held).toBe(true)
  closed.resolve()
  expect(await login).toBeInstanceOf(Error)
  expect(held).toBe(false)
})

test('unconfirmed close quarantines the account lease until exit; unprepared logout refuses', async () => {
  await expect(signOutNativeCodex()).rejects.toThrow('authority')
  closed = Promise.withResolvers<void>()
  flow = Promise.withResolvers<'connected' | 'canceled'>()
  failClose = true
  const code = Promise.withResolvers<void>()
  const login = signInNativeCodex(() => code.resolve(), { windowsDirect: runtime }).catch(error => error)
  await code.promise
  flow.resolve('connected')
  expect(await login).toBeInstanceOf(Error)
  expect(held).toBe(true)
  await expect(signOutNativeCodex({ windowsDirect: runtime })).rejects.toThrow('active')
  closed.resolve()
  await Promise.resolve()
  expect(held).toBe(false)
})

test('authorized logout retains the lease through the logout and verification clients', async () => {
  failClose = false
  closed = Promise.withResolvers<void>()
  const before = starts
  const logout = signOutNativeCodex({ windowsDirect: runtime })
  while (starts === before) await new Promise(resolve => setImmediate(resolve))
  expect(held).toBe(true)
  await expect(signInNativeCodex(() => {}, { windowsDirect: runtime })).rejects.toThrow('active')
  closed.resolve()
  await logout
  expect(starts).toBe(before + 2)
  expect(usedRuntimes.slice(before)).toEqual([runtime, runtime])
  expect(held).toBe(false)
})

test('outer operation remains exclusive across status and borrowed login', async () => {
  const operation = tryBeginWindowsDirectCodexAccountOperation()!
  failClose = false
  closed = Promise.withResolvers<void>()
  closed.resolve()
  flow = Promise.withResolvers<'connected' | 'canceled'>()
  try {
    expect(await getNativeCodexAccountStatus({ windowsDirect: runtime, accountOperation: operation })).toMatchObject({ signedIn: false })
    expect(held).toBe(true)
    const code = Promise.withResolvers<void>()
    const login = signInNativeCodex(() => code.resolve(), { windowsDirect: runtime, accountOperation: operation })
    await code.promise
    flow.resolve('connected')
    await login
    expect(held).toBe(true)
    await expect(signOutNativeCodex({ windowsDirect: runtime })).rejects.toThrow('active')
  } finally { endWindowsDirectCodexAccountOperation(operation) }
  expect(held).toBe(false)
})
