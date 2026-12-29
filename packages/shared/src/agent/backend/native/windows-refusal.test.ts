import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('Windows production setup refuses discovered runtimes and fixture environment hints', () => {
  const home = mkdtempSync(join(tmpdir(), 'native-windows-refusal-'))
  const bin = join(home, '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  for (const name of ['agy.exe', 'muse.exe']) writeFileSync(join(bin, name), 'fixture', { mode: 0o700 })
  const child = spawnSync(process.execPath, ['-e', `
    Object.defineProperty(process, 'platform', { value: 'win32' })
    Object.defineProperty(process, 'arch', { value: 'x64' })
    const { nativeSetup, nativeSetupRuntime, nativeTurn } = await import(${JSON.stringify(join(import.meta.dir, 'service.ts'))})
    const { probeManagedNative, startConfinedSetup, startManagedProbe, UnsupportedHost } =
      await import(${JSON.stringify(join(import.meta.dir, 'process.ts'))})
    const assert = await import('node:assert/strict')
    for (const provider of ['antigravity', 'muse']) {
      for (const action of ['status', 'install', 'update']) {
        const result = nativeSetupRuntime(provider, action, 'owner', true)
        assert.equal(result.kind, 'external')
        assert.equal(result.blockedReason, 'unsupported-isolation')
        assert.equal(result.canInstall, false)
        assert.equal(result.canUpdate, false)
      }
      for (const action of ['status', 'login', 'poll', 'cancel', 'submitLoginCode']) {
        assert.equal((await nativeSetup(provider, action, 'owner', {
          loginMode: provider === 'muse' ? 'device' : 'interactive',
          loginId: '10000000-0000-4000-8000-000000000001',
        })).state, 'unsupported')
      }
      assert.throws(() => startConfinedSetup(provider), UnsupportedHost)
      assert.throws(() => startManagedProbe(provider, 'fixture.exe'), UnsupportedHost)
      await assert.rejects(probeManagedNative('fixture.exe', { version: '1.0.0' }, new AbortController().signal),
        UnsupportedHost)
    }
    assert.throws(() => startConfinedSetup('muse', 'muse-login'), UnsupportedHost)
    const turn = { get permissionMode() { throw new Error('turn admission reached') } }
    await assert.rejects(nativeTurn('antigravity', turn), /Native agent turn unavailable/)
    console.log('windows-refusal-verified')
  `], { env: { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: process.env.PATH,
    CRAFT_TEST_INSTALLED_CODEX: '1', MUSKEG_TEST_NATIVE_BROKER: '1' }, encoding: 'utf8', timeout: 15000 })
  expect(child.stderr).toBe('')
  expect(child.status).toBe(0)
  expect(child.stdout.trim()).toBe('windows-refusal-verified')
})
