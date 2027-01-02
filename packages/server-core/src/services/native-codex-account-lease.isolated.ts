import { afterAll, expect, mock, test } from 'bun:test'
import { realpathSync } from 'node:fs'

const original = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
const executable = realpathSync(process.execPath)
let held = false, starts = 0, failClose = false
const usedRuntimes: unknown[] = []
let closed = Promise.withResolvers<void>()
let flow = Promise.withResolvers<'connected' | 'canceled'>()
const entering = Promise.withResolvers<void>()
mock.module('@craft-agent/shared/agent/codex', () => ({
  getNativeCodexHost: () => ({ executable, profileDir: '/fixture', pathDirs: [], disabledFeatures: [] }),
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
const { signInNativeCodex, signOutNativeCodex, cancelNativeCodexSignIn } = await import('./native-codex-account.ts')
const runtime = { operation: 'account' as const, executable, cwd: '/fixture', signal: new AbortController().signal, isCurrent: () => true } as any
afterAll(() => { Object.defineProperty(process, 'platform', { value: original, configurable: true }) })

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
