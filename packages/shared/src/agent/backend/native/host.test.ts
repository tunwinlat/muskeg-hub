import { test, expect } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, realpathSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { childProtocolConnection, NativeTransport } from './transport.ts'
import { findRuntime, nativeEnvironment, sandboxArgs, retire } from './process.ts'

test('host environment strips credentials and executable overrides', () => {
  const env = nativeEnvironment({ PATH: '.', META_API_KEY: 'dummy', NODE_OPTIONS: 'bad', GOOGLE_API_KEY: 'key' })
  expect(env.META_API_KEY).toBeUndefined()
  expect(env.NODE_OPTIONS).toBeUndefined()
  expect(env.GOOGLE_API_KEY).toBeUndefined()
  expect(env.PATH).not.toBe('.')
  const root = mkdtempSync(join(tmpdir(), 'native-binary-'))
  mkdirSync(join(root, '.local/bin'), { recursive: true })
  const executable = join(root, '.local/bin', process.platform === 'win32' ? 'muse.exe' : 'muse')
  writeFileSync(executable, 'fake', { mode: 0o700 })
  expect(findRuntime('muse', root)).toBe(realpathSync(executable))
})

test('Windows and macOS refuse setup and turns before resolving or launching a runtime', () => {
  const modulePath = join(import.meta.dir, 'process.ts')
  for (const platform of ['win32', 'darwin']) {
    const probe = spawnSync(process.execPath, ['-e', `
      Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} })
      const { startNative, UnsupportedHost } = await import(${JSON.stringify(modulePath)})
      for (const workspace of [undefined, '/workspace']) {
        try { startNative('muse', workspace); process.exit(1) }
        catch (error) { if (!(error instanceof UnsupportedHost)) process.exit(2) }
      }
    `], { encoding: 'utf8', env: nativeEnvironment() })
    expect({ status: probe.status, stderr: probe.stderr }).toEqual({ status: 0, stderr: '' })
  }
})

test('stdio handles split frames and overlapping bidirectional ids and hides error text', async () => {
  const child = spawn(process.execPath, ['-e', `
    let first = true
    process.stdin.on("data", chunk => {
      if (first) {
        first = false
        process.stdout.write('{"jsonrpc":"2.0","method":"approve",')
        setTimeout(() => console.log(' "params":{},"id":1}'), 10)
      } else if (JSON.parse(chunk.toString()).result === false) {
        console.log(JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32000,message:'secret',data:'secret'}}))
      }
    })
  `], { stdio: 'pipe', env: nativeEnvironment(), cwd: tmpdir() })
  const rpc = new NativeTransport(childProtocolConnection(child), tmpdir())
  try {
    rpc.onRequest(async () => false)
    const err = await rpc.request('hello', {}, 2000).catch(e => e)
    expect(err.code).toBe(-32000)
    expect(String(err) + JSON.stringify(err)).not.toContain('secret')
    const lost = rpc.request('wait', {})
    rpc.close()
    await expect(lost).rejects.toThrow('closed')
  } finally { retire(child) }
})

test.skipIf(process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'))('sandbox mounts only the selected checkout and vendor profile', () => {
  const root = mkdtempSync(join(tmpdir(), 'native-fixture-'))
  const home = join(root, 'home')
  const cwd = join(root, 'repo')
  mkdirSync(join(home, '.gemini'), { recursive: true })
  mkdirSync(cwd)
  writeFileSync(join(home, 'secret'), 'dummy')
  writeFileSync(join(home, '.gemini', 'marker'), 'dummy')
  expect(() => sandboxArgs('antigravity', '/usr/bin/bash', cwd, home, [join(cwd, 'private')])).toThrow()
  const args = sandboxArgs('antigravity', '/usr/bin/bash', cwd, home)
  const result = spawnSync('/usr/bin/bwrap', [...args, '-c',
    'test -f "$HOME/.gemini/marker" && test ! -e "$HOME/secret" && echo ok > result'],
    { encoding: 'utf8', env: nativeEnvironment({}, home) })
  if (/No permissions to create new namespace|Operation not permitted/.test(result.stderr)) {
    expect(result.status).not.toBe(0)
    expect(existsSync(join(cwd, 'result'))).toBe(false)
  } else {
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(existsSync(join(cwd, 'result'))).toBe(true)
  }
  expect(() => sandboxArgs('muse', '/usr/bin/bash', home, home)).toThrow()
  expect(() => sandboxArgs('muse', '/usr/bin/bash', '/', home)).toThrow()
})
