import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { getTrustedWindowsDirectExecutable, isWindowsDirectExecutablePath, readWindowsDirectMachineBinding, windowsDosPath } from './trust.ts'

test('Windows provider paths reject remote, alternate data stream, wrapper and wrong-provider names', async () => {
  expect(isWindowsDirectExecutablePath('C:\\Program Files\\Antigravity\\agy.exe', 'antigravity')).toBe(true)
  for (const path of [
    'C:agy.exe', 'agy.exe', '\\\\fileserver\\Vendor\\agy.exe', '\\\\?\\C:\\Vendor\\agy.exe',
    'C:\\Vendor\\agy.exe:input', 'C:\\Vendor\\agy.cmd', 'C:\\Vendor\\muse.exe',
    'C:\\Vendor\\..\\agy.exe', 'C:\\Vendor.\\agy.exe', 'C:/Vendor/agy.exe',
  ]) expect(isWindowsDirectExecutablePath(path, 'antigravity')).toBe(false)
  expect(await getTrustedWindowsDirectExecutable('antigravity')).toBeUndefined()
})

test('canonicalize only extended DOS paths', () => {
  expect(windowsDosPath(String.raw`\\?\C:\Vendor\agy.exe`)).toBe(String.raw`C:\Vendor\agy.exe`)
  const remote = String.raw`\\?\UNC\server\share\agy.exe`
  expect(windowsDosPath(remote)).toBe(remote)
})

test.skipIf(process.platform !== 'win32')('fingerprints actual Windows PE bytes and rejects unknown executable content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-pe-test-'))
  try {
    expect(await readWindowsDirectMachineBinding()).toMatch(/^[a-f0-9]{64}$/)
    // The embedded desktop uses Node's Windows file APIs.
    const node = Bun.which('node')
    if (!node) throw new Error('The Windows provider fingerprint fixture requires Node.')
    const executable = join(realpathSync(dir), 'agy.exe')
    copyFileSync(node, executable)
    const canonical = realpathSync(executable)
    const inspect = async () => {
      const { stdout } = await promisify(execFile)(node, [
        '--experimental-strip-types', '--input-type=module', '-e',
        `const { inspectWindowsDirectExecutable } = await import(process.argv[1])
        let refused
        const image = await inspectWindowsDirectExecutable(process.argv[2], 'antigravity', check => { refused = check })
        console.log(JSON.stringify({ digest: image?.digest, refused }))`,
        new URL('./trust.ts', import.meta.url).href, canonical,
      ], { timeout: 10_000, maxBuffer: 4096 })
      return JSON.parse(stdout) as { digest?: string; refused?: string }
    }
    const before = await inspect()
    if (!before.digest) throw new Error(`Copied Windows executable refused at: ${before.refused ?? 'unknown check'}`)
    expect(before.digest).toMatch(/^[a-f0-9]{64}$/)
    appendFileSync(executable, 'test-overlay')
    const after = await inspect()
    if (!after.digest) throw new Error(`Updated Windows executable refused at: ${after.refused ?? 'unknown check'}`)
    expect(after.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(after.digest).not.toBe(before.digest)
    writeFileSync(executable, 'not a PE executable')
    expect(await inspect()).toEqual({ refused: 'opened file metadata' })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
