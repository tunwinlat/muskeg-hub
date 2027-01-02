import { afterAll, expect, mock, test } from 'bun:test'
import { promisify } from 'node:util'
import type { DirectTurnSnapshot } from '../../../../../server-core/src/sessions/windows-direct-grant.ts'

// Exercise production grant capture and preparation with test-owned Windows host inputs.
// Probe calls are simulated; no Windows launcher, provider process, or pipe is created.
const originalPlatform = process.platform
const originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
Object.defineProperty(process, 'resourcesPath', { value: 'C:\\app', configurable: true })
const first = { executable: 'C:\\vendor\\muse.exe', digest: 'a'.repeat(64), approvalId: '11111111-1111-4111-8111-111111111111' }
let current: typeof first | undefined = first
let refreshed: typeof first | undefined = first
let refreshOverride: (() => Promise<typeof first | undefined>) | undefined
let probes = 0
let launchCommits = 0
let stdioWrites = 0
const same = (a: typeof first | undefined, b: typeof first | undefined) => !!a && !!b &&
  a.executable === b.executable && a.digest === b.digest && a.approvalId === b.approvalId
mock.module('./trust.ts', () => ({
  readWindowsDirectApproval: () => current,
  isWindowsDirectApprovalIdentityCurrent: (_provider: string, identity: string) => !!current && identity === `muse:${current.approvalId}`,
  isWindowsDirectTrustCurrent: (_provider: string, approval: typeof first) => same(current, approval),
  getTrustedWindowsDirectExecutable: async () => refreshOverride ? refreshOverride() : same(current, refreshed) ? refreshed : undefined,
  windowsDosPath: (path: string) => path,
}))
const realFs = await import('node:fs/promises')
mock.module('node:fs/promises', () => ({ ...realFs, realpath: async (path: string) => path,
  stat: async () => ({ isDirectory: () => true }) }))
const realFsSync = await import('node:fs')
let directoryInode = 2n
mock.module('node:fs', () => ({ ...realFsSync,
  realpathSync: (path: string) => path === 'C:\\workspace' ? path : realFsSync.realpathSync(path),
  statSync: (path: string, options?: unknown) => path === 'C:\\workspace'
    ? { isDirectory: () => true, dev: 1n, ino: directoryInode }
    : (realFsSync.statSync as any)(path, options),
}))
const execFile = Object.assign(() => {}, { [promisify.custom]: async (_exe: string, args: string[]) => {
  if (!['--probe', '--probe-directory'].includes(args[0]!)) throw new Error('Unexpected process launch')
  probes++
  return { stdout: '', stderr: '' }
} })
mock.module('node:child_process', () => ({ execFile }))
const { captureDirectTurnGrant } = await import('../../../../../server-core/src/sessions/windows-direct-grant.ts')
const { prepareWindowsDirectRuntime } = await import('./runtime.ts')

afterAll(() => {
  mock.restore()
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  if (originalResources) Object.defineProperty(process, 'resourcesPath', originalResources)
  else Reflect.deleteProperty(process, 'resourcesPath')
})

function issued() {
  const identity = `muse:${first.approvalId}`
  const snapshot: DirectTurnSnapshot = { provider: 'muse', workspaceId: 'workspace', workspaceRoot: 'C:\\workspace',
    attachmentId: 'attachment', sessionId: 'session', connectionSlug: 'connection', model: 'model', cwd: 'C:\\workspace',
    cwdIdentity: '1:2', registrationEpoch: '1', connectionEpoch: '1', accountRevision: '1',
    connectionFingerprint: 'fingerprint', approvalIdentity: identity, policyGeneration: '1', turnGeneration: 1,
    signal: new AbortController().signal }
  return captureDirectTurnGrant(() => current && same(current, first) ? snapshot : undefined)
}

async function syntheticDispatch(grant: ReturnType<typeof issued>) {
  const prepared = await prepareWindowsDirectRuntime(grant, 'muse', 'turn', 'C:\\workspace')
  const command = prepared.command(['serve'])
  // Test-only launch/stdio boundary, deliberately downstream of real preparation.
  launchCommits++
  stdioWrites++
  await prepared.dispose()
  return { prepared, command }
}

test('issued identity reaches real preparation and the exact approved hash reaches its launch command', async () => {
  current = first; refreshed = first
  const grant = issued()
  const { prepared, command } = await syntheticDispatch(grant)
  expect(grant.approvalIdentity).toBe(`muse:${first.approvalId}`)
  expect(grant.expectedCwd).toBe('C:\\workspace')
  expect(grant.expectedCwdIdentity).toBe('1:2')
  expect(prepared.runtimeIdentity).toBe(`${first.approvalId}:${first.digest}`)
  expect(command.args).toEqual(['--run', String(process.pid), 'muse', first.digest, first.executable, 'serve'])
  expect(probes).toBeGreaterThan(0)
  expect(launchCommits).toBe(1)
  expect(stdioWrites).toBe(1)
})

test('a replaced working directory refuses before launch', async () => {
  current = first; refreshed = first; launchCommits = 0; stdioWrites = 0
  const grant = issued()
  directoryInode = 3n
  try {
    await expect(syntheticDispatch(grant)).rejects.toThrow()
    expect(launchCommits).toBe(0)
    expect(stdioWrites).toBe(0)
  } finally { directoryInode = 2n }
})

test('different approval, revoked approval, changed digest and same-byte reapproval refuse before launch', async () => {
  launchCommits = 0; stdioWrites = 0
  for (const replacement of [
    { ...first, executable: 'C:\\other\\muse.exe', approvalId: '22222222-2222-4222-8222-222222222222' },
    undefined,
    { ...first, digest: 'b'.repeat(64) },
    { ...first, approvalId: '22222222-2222-4222-8222-222222222222' },
  ]) {
    current = first; refreshed = first
    const grant = issued()
    current = replacement; refreshed = replacement
    await expect(syntheticDispatch(grant)).rejects.toThrow()
    expect(launchCommits).toBe(0)
    expect(stdioWrites).toBe(0)
  }
})

test('independent refresh cannot substitute a different approval during preparation', async () => {
  current = first; refreshed = first; launchCommits = 0; stdioWrites = 0
  const grant = issued()
  // Simulate a stale issuer snapshot while the independent runtime refresh returns
  // a new approval for identical bytes. The runtime must compare the IDs itself.
  refreshOverride = async () => ({ ...first, approvalId: '22222222-2222-4222-8222-222222222222' })
  const previousProbes = probes
  try {
    await expect(syntheticDispatch(grant)).rejects.toThrow()
    expect(probes).toBe(previousProbes)
    expect(launchCommits).toBe(0)
    expect(stdioWrites).toBe(0)
  } finally { refreshOverride = undefined }
})
