import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { resolveConfigDir } from '@craft-agent/shared/config/paths'

/** No workspace-derived value is ever used as a path component. */
export function ownershipKey(root: string, sessionId: string): string {
  return createHash('sha256').update(JSON.stringify([root, sessionId])).digest('hex')
}

/** Read only trusted, app-owned bindings. Failure is deliberately indistinguishable from absence. */
export async function readRecoveryOwnership(workspaceRoot: string, sessionId: string) {
  try {
    const root = await realpath(workspaceRoot)
    const dir = join(resolveConfigDir(), 'sdk-recovery-ownership')
    const directory = await lstat(dir)
    if (!directory.isDirectory() || directory.isSymbolicLink()) return null
    const filename = join(dir, `${ownershipKey(root, sessionId)}.json`)
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const before = await file.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > 16384n) return null
      const data = await file.readFile()
      const after = await file.stat({ bigint: true })
      if (after.nlink !== 1n || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return null
      const value: unknown = JSON.parse(data.toString('utf8'))
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const record = value as Record<string, unknown>
      if (record.version !== 1 || record.backend !== 'claude' || record.workspaceRoot !== root || record.sessionId !== sessionId ||
          typeof record.sdkSessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record.sdkSessionId) ||
          typeof record.sdkCwd !== 'string' || !isAbsolute(record.sdkCwd) || typeof record.isPrivate !== 'boolean') return null
      if (await realpath(record.sdkCwd) !== record.sdkCwd) return null
      return { sdkSessionId: record.sdkSessionId, sdkCwd: record.sdkCwd, isPrivate: record.isPrivate }
    } finally { await file.close() }
  } catch { return null }
}
