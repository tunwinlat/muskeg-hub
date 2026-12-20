import { describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, writeFile, symlink, link } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ownershipKey, readRecoveryOwnership } from './sdk-recovery-ownership.ts'

describe('recovery ownership', () => {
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
