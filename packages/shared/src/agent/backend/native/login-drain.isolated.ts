import { afterAll, expect, mock, test } from 'bun:test'
const platform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
const exit = Promise.withResolvers<void>()
const childRegistered = Promise.withResolvers<void>()
mock.module('./windows-direct.ts', () => ({
  windowsDirectVendorGrant: (authority: any, provider: string, operation: string) =>
    authority?.windowsDirect?.provider === provider && authority.windowsDirect.operation === operation ? authority.windowsDirect : undefined,
  WindowsVendorResumeUnavailable: class extends Error {},
  runWindowsDirectVendor: async (_provider: unknown, _operation: unknown, _authority: unknown,
    _controller: unknown, _action: unknown, _turn: unknown, onOwnedChild: (closed: Promise<void>) => void) => {
    onOwnedChild(exit.promise)
    childRegistered.resolve()
    throw new Error('Synthetic retirement timeout')
  },
}))
const { nativeSetup, isWindowsDirectLoginBusy } = await import('./service.ts')
afterAll(() => { exit.resolve(); Object.defineProperty(process, 'platform', { value: platform, configurable: true }) })

test('unconfirmed direct child retirement keeps accepted login busy after timeout', async () => {
  const signal = new AbortController().signal
  const base = { workspaceId: 'fixture', workspaceRoot: '/fixture', attachmentId: 'fixture', policyGeneration: 'fixture', signal, isCurrent: () => true }
  const owner = { ...base, windowsDirect: { ...base, provider: 'muse' as const, operation: 'login' as const,
    privacy: 'public' as const, approvalIdentity: 'fixture' } }
  let accepted = 0
  const result = await nativeSetup('muse', 'login', 'owner', { loginMode: 'device' }, owner,
    { onWindowsDirectLoginAccepted() { accepted++ } })
  expect(result.state).toBe('pending')
  await childRegistered.promise
  await Promise.resolve()
  expect(isWindowsDirectLoginBusy('muse')).toBe(true)
  expect(accepted).toBe(1)
  exit.resolve()
  for (let i = 0; i < 20 && isWindowsDirectLoginBusy('muse'); i++) await new Promise(resolve => setImmediate(resolve))
  expect(isWindowsDirectLoginBusy('muse')).toBe(false)
})
