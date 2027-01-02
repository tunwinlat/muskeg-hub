import { afterEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopWindowsDirectTrust, DesktopWindowsDirectTrustStore } from '../windows-direct-trust'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'direct-trust-test-'))
  dirs.push(dir)
  const crypto = {
    async encrypt(text: string) { return Buffer.from('fixture:' + text) },
    async decrypt(bytes: Buffer) {
      const value = bytes.toString()
      if (!value.startsWith('fixture:')) throw new Error('Wrong test profile')
      return value.slice('fixture:'.length)
    },
  }
  const store = new DesktopWindowsDirectTrustStore(dir, crypto)
  const executable = 'C:\\Test Provider\\agy.exe'
  const digest = 'a'.repeat(64)
  const dialogs = {
    bundledCodex: mock(() => 'C:\\Packaged\\codex.exe'),
    choose: mock(async () => executable),
    confirm: mock(async () => true),
  }
  const inspect = mock(async (path: string) => ({ executable: path, digest }))
  const trust = new DesktopWindowsDirectTrust(store, dialogs, inspect)
  return { trust, store, dir, crypto, dialogs, inspect, executable, digest }
}

test('a current desktop picker approves only the exact provider file and reapproval retires its old identity', async () => {
  const f = setup()
  const select = () => f.trust.invoke(7, () => true, 'select', 'antigravity')
  const statuses = await select()
  expect(statuses).toContainEqual({ provider: 'antigravity', executable: f.executable })
  expect(f.dialogs.confirm).toHaveBeenCalledWith(7, 'antigravity', f.executable, f.digest)
  expect(f.inspect).toHaveBeenCalledTimes(2)
  const first = (await f.store.read('antigravity'))!
  expect(f.store.isCurrent('antigravity', first)).toBe(true)
  expect(await f.store.read('muse')).toBeUndefined()
  expect(readFileSync(join(f.dir, 'windows-direct-antigravity.approval'), 'utf8')).not.toContain(f.executable)

  const reloaded = new DesktopWindowsDirectTrustStore(f.dir, f.crypto)
  expect(await reloaded.read('antigravity')).toEqual(first)
  await select()
  expect(f.store.isCurrent('antigravity', first)).toBe(false)
  const second = (await f.store.read('antigravity'))!
  expect(second.approvalId).not.toBe(first.approvalId)
  await f.trust.invoke(7, () => true, 'revoke', 'antigravity')
  expect(f.store.snapshot('antigravity')).toBeUndefined()
  expect(f.store.isCurrent('antigravity', second)).toBe(false)
})

test('never accepts a renderer path and uses the bundled resolver for Codex', async () => {
  const f = setup()
  await expect(f.trust.invoke(7, () => true, 'select', { provider: 'muse', path: f.executable })).rejects.toThrow()
  expect(f.dialogs.choose).not.toHaveBeenCalled()
  await f.trust.invoke(7, () => true, 'select', 'codex')
  expect(f.dialogs.bundledCodex).toHaveBeenCalledTimes(1)
  expect(f.dialogs.choose).not.toHaveBeenCalled()
})

test('rejects a file changed during consent and loses approval when the attachment or revision changes', async () => {
  const f = setup()
  const select = (current = () => true) => f.trust.invoke(7, current, 'select', 'antigravity')
  f.inspect.mockResolvedValueOnce({ executable: f.executable, digest: f.digest })
    .mockResolvedValueOnce({ executable: f.executable, digest: 'b'.repeat(64) })
  await expect(select()).rejects.toThrow('changed')
  expect(await f.store.read('antigravity')).toBeUndefined()

  let live = true
  f.dialogs.confirm.mockImplementationOnce(async () => { live = false; return true })
  await expect(select(() => live)).rejects.toThrow('expired')
  expect(await f.store.read('antigravity')).toBeUndefined()

  f.dialogs.confirm.mockImplementationOnce(async () => {
    await f.trust.invoke(7, () => true, 'revoke', 'antigravity')
    return true
  })
  await expect(select()).rejects.toThrow('expired')
  expect(await f.store.read('antigravity')).toBeUndefined()
})
