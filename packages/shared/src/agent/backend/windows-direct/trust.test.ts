import { expect, test } from 'bun:test'
import { execFile } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { getTrustedWindowsDirectExecutable, inspectWindowsDirectExecutable, isWindowsDirectExecutablePath, readWindowsDirectMachineBinding } from './trust.ts'

test('Windows provider paths reject remote, alternate data stream, wrapper and wrong-provider names', async () => {
  expect(isWindowsDirectExecutablePath('C:\\Program Files\\Antigravity\\agy.exe', 'antigravity')).toBe(true)
  for (const path of [
    'C:agy.exe', 'agy.exe', '\\\\fileserver\\Vendor\\agy.exe', '\\\\?\\C:\\Vendor\\agy.exe',
    'C:\\Vendor\\agy.exe:input', 'C:\\Vendor\\agy.cmd', 'C:\\Vendor\\muse.exe',
    'C:\\Vendor\\..\\agy.exe', 'C:\\Vendor.\\agy.exe', 'C:/Vendor/agy.exe',
  ]) expect(isWindowsDirectExecutablePath(path, 'antigravity')).toBe(false)
  expect(await getTrustedWindowsDirectExecutable('antigravity')).toBeUndefined()
})

test.skipIf(process.platform !== 'win32')('fingerprints actual Windows PE bytes and rejects unknown executable content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-pe-test-'))
  try {
    expect(await readWindowsDirectMachineBinding()).toMatch(/^[a-f0-9]{64}$/)
    const executable = join(realpathSync(dir), 'agy.exe')
    copyFileSync(process.execPath, executable)
    const canonical = realpathSync(executable)
    const before = await inspectWindowsDirectExecutable(canonical, 'antigravity')
    expect(before?.digest).toMatch(/^[a-f0-9]{64}$/)
    // The desktop uses Node's Windows file APIs. Check the same executable
    // there because Bun and Node can populate path and handle stats differently.
    const node = Bun.which('node')
    if (!node) throw new Error('The Windows provider fingerprint fixture requires Node.')
    const { stdout } = await promisify(execFile)(node, [
      '--experimental-strip-types', '--input-type=module', '-e',
      `const { inspectWindowsDirectExecutable } = await import(process.argv[1])
      console.log(JSON.stringify(await inspectWindowsDirectExecutable(process.argv[2], 'antigravity') ?? null))`,
      new URL('./trust.ts', import.meta.url).href, canonical,
    ], { timeout: 15_000, maxBuffer: 4096 })
    expect(JSON.parse(stdout)).toEqual(before)
    appendFileSync(executable, 'test-overlay')
    const after = await inspectWindowsDirectExecutable(canonical, 'antigravity')
    expect(after?.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(after?.digest).not.toBe(before?.digest)
    writeFileSync(executable, 'not a PE executable')
    expect(await inspectWindowsDirectExecutable(canonical, 'antigravity')).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)
