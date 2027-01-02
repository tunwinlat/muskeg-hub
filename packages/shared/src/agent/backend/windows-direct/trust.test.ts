import { expect, test } from 'bun:test'
import { appendFileSync, copyFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    appendFileSync(executable, 'test-overlay')
    const after = await inspectWindowsDirectExecutable(canonical, 'antigravity')
    expect(after?.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(after?.digest).not.toBe(before?.digest)
    writeFileSync(executable, 'not a PE executable')
    expect(await inspectWindowsDirectExecutable(canonical, 'antigravity')).toBeUndefined()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
