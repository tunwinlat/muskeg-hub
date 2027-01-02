import { afterAll, expect, mock, test } from 'bun:test'
const platform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
class UnsupportedHost extends Error {}
class MissingRuntime extends Error {}
mock.module('./setup-host.ts', () => ({ windowsNativeCapability: () => ({ permits: () => true }), UnsupportedHost, MissingRuntime,
  supportsIsolation: () => false, supportsManagedIsolation: () => false, remoteAntigravityRuntime: () => undefined,
  nativeArtifact: () => undefined, nativePayloadFetch: undefined, findExternalRuntime: () => { throw new MissingRuntime() },
  retire: () => {}, startNative: () => {}, startConfinedSetup: () => {}, startManagedProbe: () => {},
  startRemoteAntigravityLogin: () => {}, probeManagedNative: () => {},
}))
mock.module('./windows-lifecycle.ts', () => ({
  guardedNativeApproval: async () => false,
  runWindowsNative: async (_cap: unknown, _provider: unknown, _kind: unknown, _owner: unknown, _signal: unknown,
    _action: unknown, _folders: unknown, _cwd: unknown, onQuarantine: () => void) => {
    onQuarantine()
    throw new Error('Synthetic unknown retirement')
  },
}))
const { nativeSetup, isWindowsNativeLoginBusy, isWindowsDirectLoginBusy } = await import('./service.ts')
afterAll(() => { Object.defineProperty(process, 'platform', { value: platform, configurable: true }) })

test('quarantined protected Windows login retains provider busy and rejects duplicate admission', async () => {
  const authority = { workspaceId: 'fixture', workspaceRoot: '/fixture', attachmentId: 'fixture',
    policyGeneration: 'fixture', signal: new AbortController().signal, isCurrent: () => true }
  let admitted = 0
  const lifecycle = { onWindowsNativeLoginAccepted() { admitted++ } }
  const result = await nativeSetup('muse', 'login', 'owner', { loginMode: 'device' }, authority, lifecycle)
  expect(result.state).toBe('pending')
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  expect(isWindowsNativeLoginBusy('muse')).toBe(true)
  expect(isWindowsDirectLoginBusy('muse')).toBe(true)
  expect(isWindowsNativeLoginBusy('antigravity')).toBe(false)
  expect((await nativeSetup('muse', 'poll', 'owner', { loginId: result.loginId }, authority)).state).toBe('error')
  expect((await nativeSetup('muse', 'login', 'owner', { loginMode: 'device' }, authority, lifecycle)).state).toBe('error')
  expect(admitted).toBe(1)
})
