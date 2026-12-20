import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, writeFile, symlink, link, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ownershipKey, readRecoveryOwnership, writeRecoveryOwnership, writeRecoveryReceipt, hasRecoveryReceipt } from './sdk-recovery-ownership.ts'

describe('recovery ownership', () => {
  it('writes durable bindings, preserves privacy, and refuses conflicts under concurrency', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ownership-write-'))
    const root = join(base, 'workspace')
    const config = join(base, 'config')
    await mkdir(root)
    const previous = process.env.CRAFT_CONFIG_DIR
    process.env.CRAFT_CONFIG_DIR = config
    try {
      const input = { workspaceRoot: root, sessionId: 'session', sdkCwd: root, sdkSessionId: '12345678-1234-1234-1234-123456789abc', isPrivate: false }
      await Promise.all([writeRecoveryOwnership(input), writeRecoveryOwnership({ ...input, isPrivate: true })])
      await writeRecoveryOwnership(input)
      expect(await readRecoveryOwnership(root, input.sessionId)).toEqual({ sdkSessionId: input.sdkSessionId, sdkCwd: root, isPrivate: true })
      await expect(writeRecoveryOwnership({ ...input, sdkSessionId: '22345678-1234-1234-1234-123456789abc' })).rejects.toThrow()
      await expect(writeRecoveryOwnership({ ...input, sdkSessionId: 'invalid' })).rejects.toThrow()
      const race = { ...input, sessionId: 'race' }
      const results = await Promise.allSettled([writeRecoveryOwnership(race), writeRecoveryOwnership({ ...race, sdkSessionId: '22345678-1234-1234-1234-123456789abc' })])
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
      expect(await readRecoveryOwnership(root, 'race')).not.toBeNull()
      expect((await stat(join(config, 'sdk-recovery-ownership'))).mode & 0o777).toBe(0o700)
      expect((await stat(join(config, 'sdk-recovery-ownership', `${ownershipKey(root, input.sessionId)}.json`))).mode & 0o777).toBe(0o600)
      expect((await readRecoveryOwnership(root, input.sessionId))?.isPrivate).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.CRAFT_CONFIG_DIR
      else process.env.CRAFT_CONFIG_DIR = previous
    }
  })
  it('requires an exact app-owned binding and rejects linked files', async () => {
    const base = await mkdtemp(join(tmpdir(), 'ownership-'))
    const config = join(base, 'config')
    const root = join(base, 'workspace')
    const other = join(base, 'other')
    const dir = join(config, 'sdk-recovery-ownership')
    await mkdir(dir, { recursive: true })
    await mkdir(root)
    await mkdir(other)
    const previous = process.env.CRAFT_CONFIG_DIR
    process.env.CRAFT_CONFIG_DIR = config
    try {
      const id = 'session-one'
      const path = join(dir, `${ownershipKey(root, id)}.json`)
      expect(await readRecoveryOwnership(root, id)).toBeNull()
      await writeFile(path, JSON.stringify({ version: 1, backend: 'claude', workspaceRoot: root, sessionId: id, sdkSessionId: '12345678-1234-1234-1234-123456789abc', sdkCwd: root, isPrivate: true }))
      expect(await readRecoveryOwnership(root, id)).toEqual({ sdkSessionId: '12345678-1234-1234-1234-123456789abc', sdkCwd: root, isPrivate: true })
      expect(await readRecoveryOwnership(other, id)).toBeNull()
      expect(await readRecoveryOwnership(root, 'other')).toBeNull()
      await writeFile(join(dir, `${ownershipKey(other, id)}.json`), JSON.stringify({ version: 1, backend: 'claude', workspaceRoot: root, sessionId: id, sdkSessionId: '12345678-1234-1234-1234-123456789abc', sdkCwd: root, isPrivate: false }))
      expect(await readRecoveryOwnership(other, id)).toBeNull()
      await link(path, join(base, 'hardlink'))
      expect(await readRecoveryOwnership(root, id)).toBeNull()
      await symlink(path, join(dir, `${ownershipKey(root, 'linked')}.json`))
      expect(await readRecoveryOwnership(root, 'linked')).toBeNull()
    } finally {
      if (previous === undefined) delete process.env.CRAFT_CONFIG_DIR
      else process.env.CRAFT_CONFIG_DIR = previous
    }
  })
})

it('accepts only the exact server recovery receipt and refuses a failed guard', async () => {
  const base = await mkdtemp(join(tmpdir(), 'receipt-'))
  const root = join(base, 'workspace')
  const other = join(base, 'other')
  await mkdir(root)
  await mkdir(other)
  const previous = process.env.CRAFT_CONFIG_DIR
  process.env.CRAFT_CONFIG_DIR = join(base, 'config')
  try {
    expect(await hasRecoveryReceipt(root, 'old', 'new', 'nonce')).toBe(false)
    await expect(writeRecoveryReceipt(root, 'old', 'new', 'nonce', () => { throw new Error('privacy changed') })).rejects.toThrow()
    expect(await hasRecoveryReceipt(root, 'old', 'new', 'nonce')).toBe(false)
    await writeRecoveryReceipt(root, 'old', 'new', 'nonce', () => {})
    expect(await hasRecoveryReceipt(root, 'old', 'new', 'nonce')).toBe(true)
    expect(await hasRecoveryReceipt(root, 'old', 'new', 'different-instance')).toBe(false)
    expect(await hasRecoveryReceipt(root, 'other', 'new', 'nonce')).toBe(false)
    expect(await hasRecoveryReceipt(other, 'old', 'new', 'nonce')).toBe(false)
    expect(await hasRecoveryReceipt(root, 'old', 'other', 'nonce')).toBe(false)
  } finally {
    if (previous === undefined) delete process.env.CRAFT_CONFIG_DIR
    else process.env.CRAFT_CONFIG_DIR = previous
  }
})
