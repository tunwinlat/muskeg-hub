import { afterAll, expect, mock, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// This exercises real stdio and child teardown with a synthetic CLI, not OS isolation.
const root = mkdtempSync(join(tmpdir(), 'native-login-fixture-'))
process.env.CRAFT_CONFIG_DIR = join(root, 'config')
const fixture = join(root, 'cli.js')
const record = join(root, 'events')
writeFileSync(fixture, `
const fs = require('node:fs'); const readline = require('node:readline');
const record = process.argv[2];
let loginStarted = false;
process.on('SIGTERM', () => { if (loginStarted && fs.readFileSync(record + '.stall','utf8') === 'yes') return; fs.appendFileSync(record, 'exit\\n'); process.exit(0) });
readline.createInterface({input: process.stdin}).on('line', line => {
  const req = JSON.parse(line); if (!req.id) return;
  fs.appendFileSync(record, req.method + (req.method === 'account/loginCancel' ? ':' + ('params' in req) : '') + '\\n');
  let result;
  if (req.method === 'initialize') result = {experimentalApi:true};
  else if (req.method === 'account/read') { if (fs.readFileSync(record + '.stall','utf8') === 'probe') { setInterval(() => {}, 1000); return; } result = {state:'loggedOut', credentialRequired:true}; }
  else if (req.method === 'account/loginStart') { loginStarted = true; if (fs.readFileSync(record + '.stall','utf8') === 'yes') setInterval(() => {}, 1000); result = {verificationUrl:'https://auth.meta.com/device',userCode:'TEST-CODE'}; }
  else if (req.method === 'account/loginCancel') { if (fs.readFileSync(record + '.stall','utf8') !== 'yes') setTimeout(() => reply({cancelled:true}), 200); return; }
  else throw Error('unexpected method');
  reply(result);
  function reply(result) { process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:req.id,result})+'\\n') }
});
`)
class MissingRuntime extends Error {}
class UnsupportedHost extends Error {}
let children = 0
let failStart = false
let failedSpawnAttempts = 0
const exits: Array<string | null> = []
const actualProcess = await import('./process.ts')
const { nativeRuntimeAdmission } = await import('./managed-runtime-lock.ts')
const { manageNativeRuntime } = await import('./managed-runtime.ts')
mock.module('./process.ts', () => ({
  ...actualProcess,
  MissingRuntime, UnsupportedHost, supportsIsolation: () => true,
  startNative: () => {
    if (failStart) { failedSpawnAttempts++; throw new Error('synthetic spawn failure') }
    const cwd = mkdtempSync(join(root, 'setup-'))
    const child = spawn(process.execPath, [fixture, record], { cwd, env: { HOME: root, PATH: '/usr/bin:/bin' }, stdio: 'pipe' })
    children++
    child.once('close', (_code, signal) => { children--; exits.push(signal) })
    return { cwd, child }
  },
}))

const nativeTimers = globalThis.setTimeout
// Only the service's ten-minute deadline is accelerated; vendor cancellation stays real-time.
globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) =>
  nativeTimers(fn, ms === 600_000 ? 1_000 : ms, ...args)) as typeof setTimeout
afterAll(() => { globalThis.setTimeout = nativeTimers; mock.restore() })
const { nativeSetup } = await import('./service.ts')
const lines = () => existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n') : []
const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 400 && !fn(); i++) await Bun.sleep(10)
  expect(fn()).toBe(true)
}

test.skipIf(process.platform === 'win32')('cancel and expiry flush vendor cancellation and block re-entry until process exit', async () => {
  for (const mode of ['cancel', 'expiry', 'stall'] as const) {
    writeFileSync(record, '')
    writeFileSync(record + '.stall', mode === 'stall' ? 'yes' : 'no')
    exits.length = 0
    expect((await nativeSetup('muse', 'login', 'owner')).state).toBe('pending')
    await waitFor(() => lines().includes('account/loginStart'))
    expect((await nativeSetup('muse', 'cancel', 'other')).state).toBe('error')
    if (mode !== 'expiry') expect((await nativeSetup('muse', 'cancel', 'owner')).state).toBe('cancelled')
    else await waitFor(() => lines().includes('account/loginCancel:false'))
    await waitFor(() => lines().includes('account/loginCancel:false'))
    expect((await nativeSetup('muse', 'login', 'owner')).state).toBe('error')
    expect(nativeRuntimeAdmission.enterUpdate('muse')).toBeUndefined()
    if (mode === 'stall') {
      const host = {
        artifact: { platform: process.platform, arch: process.arch, version: '2', url: 'https://example.invalid/file', size: 1, algorithm: 'sha256' as const, digest: '0'.repeat(64), format: 'executable' as const },
        isolation: true, installedExternally: () => false,
        fetchPayload: async () => { throw new Error('unexpected fetch') },
        probe: async () => { throw new Error('unexpected probe') },
      }
      const management = manageNativeRuntime('muse', 'install', 'owner', true, host)
      expect(management.blockedReason).toBe('runtime-busy')
      expect(management.operation).toBeUndefined()
      const directory = join(root, 'config', 'native-runtimes', 'muse')
      mkdirSync(join(directory, 'generation-test12'), { recursive: true, mode: 0o700 })
      writeFileSync(join(directory, 'generation-test12', 'runtime'), 'fixture', { mode: 0o700 })
      writeFileSync(join(directory, 'active.json'), JSON.stringify({ generation: 'generation-test12', version: '1', platform: process.platform, arch: process.arch }), { mode: 0o600 })
      const update = manageNativeRuntime('muse', 'update', 'owner', true, host)
      expect(update.blockedReason).toBe('runtime-busy')
      expect(update.operation).toBeUndefined()
    }
    if (mode === 'expiry') expect((await nativeSetup('muse', 'poll', 'owner')).state).toBe('expired')
    await waitFor(() => children === 0)
    const release = nativeRuntimeAdmission.enterUpdate('muse')
    expect(release).toBeDefined()
    release?.()
    expect(exits).toHaveLength(2)
    if (mode === 'stall') expect(exits.at(-1)).toBe('SIGKILL')
    expect((await nativeSetup('muse', 'poll', 'owner')).state).toBe('expired')
  }
}, 15_000)

test.skipIf(process.platform === 'win32')('immediate cancellation during preflight keeps admission until close', async () => {
  writeFileSync(record, '')
  writeFileSync(record + '.stall', 'probe')
  expect((await nativeSetup('muse', 'login', 'owner')).state).toBe('pending')
  await waitFor(() => lines().includes('account/read'))
  expect((await nativeSetup('muse', 'cancel', 'owner')).state).toBe('cancelled')
  expect((await nativeSetup('muse', 'login', 'owner')).state).toBe('error')
  expect(nativeRuntimeAdmission.enterUpdate('muse')).toBeUndefined()
  await waitFor(() => children === 0)
  expect(lines()).not.toContain('account/loginStart')
  const release = nativeRuntimeAdmission.enterUpdate('muse')
  expect(release).toBeDefined()
  release?.()
}, 10_000)

test('spawn failure releases runtime admission', async () => {
  failStart = true
  try {
    expect((await nativeSetup('muse', 'status', 'owner')).state).toBe('error')
    expect(failedSpawnAttempts).toBe(1)
    const release = nativeRuntimeAdmission.enterUpdate('muse')
    expect(release).toBeDefined()
    release?.()
  } finally { failStart = false }
})
