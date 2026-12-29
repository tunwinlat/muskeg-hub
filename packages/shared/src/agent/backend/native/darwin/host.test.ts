import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const arch of ['arm64', 'x64']) {
  test.skipIf(process.platform === 'win32')(`Darwin ${arch} refuses setup, installer probes and turns before starting a CLI`, () => {
    const home = mkdtempSync(join(tmpdir(), 'native-darwin-'))
    try {
      const bin = join(home, '.local', 'bin')
      const workspace = join(home, 'repo')
      mkdirSync(bin, { recursive: true })
      mkdirSync(workspace)
      for (const name of ['agy', 'muse']) {
        writeFileSync(join(bin, name), '#!/bin/sh\ntouch "$HOME/native-started"\n', { mode: 0o700 })
      }
      // Exercise the platform gate on every CI host. This does not emulate Darwin isolation.
      const result = spawnSync(process.execPath, ['-e', `
        import assert from 'node:assert/strict'
        import { realpathSync } from 'node:fs'
        import { join } from 'node:path'
        Object.defineProperty(process, 'platform', { value: 'darwin' })
        Object.defineProperty(process, 'arch', { value: ${JSON.stringify(arch)} })
        const { findRuntime, probeManagedNative, startManagedProbe, startNative, supportsIsolation, UnsupportedHost } =
          await import(${JSON.stringify(new URL('../process.ts', import.meta.url).href)})
        const { nativeSetup, nativeSetupRuntime, nativeTurn } =
          await import(${JSON.stringify(new URL('../service.ts', import.meta.url).href)})
        assert.equal(supportsIsolation(), false)
        for (const [provider, executable] of [['antigravity', 'agy'], ['muse', 'muse']]) {
          const binary = realpathSync(join(process.env.HOME, '.local', 'bin', executable))
          assert.equal(findRuntime(provider, process.env.HOME), binary)
          assert.throws(() => startNative(provider), UnsupportedHost)
          assert.throws(() => startNative(provider, process.env.NATIVE_WORKSPACE), UnsupportedHost)
          assert.throws(() => startManagedProbe(provider, binary), UnsupportedHost)
          await assert.rejects(probeManagedNative(binary, { version: '1.0.0' }, new AbortController().signal),
            UnsupportedHost)
          for (const action of ['status', 'install', 'update']) {
            const runtime = nativeSetupRuntime(provider, action, 'fixture', true)
            assert.equal(runtime.blockedReason, 'unsupported-isolation')
            assert.equal(runtime.canInstall, false)
            assert.equal(runtime.canUpdate, false)
            assert.equal(runtime.operation, undefined)
          }
          for (const action of ['status', 'login', 'poll']) {
            assert.deepEqual(await nativeSetup(provider, action, 'fixture'), { state: 'unsupported' })
          }
          await assert.rejects(nativeTurn(provider, {
            cwd: process.env.NATIVE_WORKSPACE,
            permissionMode: 'allow-all',
          }), /Native agent turn unavailable/)
        }
      `], {
        env: { HOME: home, PATH: '/usr/bin:/bin', TMPDIR: home, NATIVE_WORKSPACE: workspace },
        timeout: 5_000,
        encoding: 'utf8',
      })
      expect(result.error).toBeUndefined()
      expect(result.stderr).toBe('')
      expect(result.status).toBe(0)
      expect(existsSync(join(home, 'native-started'))).toBe(false)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
}
