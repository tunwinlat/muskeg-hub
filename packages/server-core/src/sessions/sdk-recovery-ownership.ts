import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, realpath, rmdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { resolveConfigDir } from '@craft-agent/shared/config/paths'
import { atomicWriteFileSyncDurable } from '../../../shared/src/utils/atomic-replace.ts'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const maxBytes = 16384

export interface RecoveryOwnershipInput {
  workspaceRoot: string
  sessionId: string
  sdkCwd: string
  sdkSessionId: string
  isPrivate: boolean
}

/** Serializes cooperating writers across processes. A stale lock fails closed. */
export async function writeRecoveryOwnership(input: RecoveryOwnershipInput): Promise<void> {
  if (!input.sessionId || !uuid.test(input.sdkSessionId) || typeof input.isPrivate !== 'boolean') throw new Error('Invalid recovery ownership')
  const root = await realpath(input.workspaceRoot)
  const cwd = await realpath(input.sdkCwd)
  const dir = join(resolveConfigDir(), 'sdk-recovery-ownership')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const directory = await lstat(dir)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid recovery ownership directory')
  await chmod(dir, 0o700)
  const filename = join(dir, `${ownershipKey(root, input.sessionId)}.json`)
  const lock = `${filename}.lock`
  let acquired = false
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await mkdir(lock, { mode: 0o700 }); acquired = true; break }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  if (!acquired) throw new Error('Recovery ownership is locked')
  try {
    let exists = true
    try { await lstat(filename) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      exists = false
    }
    const existing = exists ? await readRecoveryOwnership(root, input.sessionId) : null
    if (exists && (!existing || existing.sdkSessionId.toLowerCase() !== input.sdkSessionId.toLowerCase() || existing.sdkCwd !== cwd)) throw new Error('Conflicting or invalid recovery ownership')
    const record = { version: 1, backend: 'claude', workspaceRoot: root, sessionId: input.sessionId, sdkCwd: cwd, sdkSessionId: existing?.sdkSessionId ?? input.sdkSessionId, isPrivate: !!existing?.isPrivate || input.isPrivate }
    const data = JSON.stringify(record)
    if (Buffer.byteLength(data) > maxBytes) throw new Error('Recovery ownership too large')
    if (exists) await chmod(filename, 0o600)
    if (existing && existing.isPrivate === record.isPrivate) return
    atomicWriteFileSyncDurable(filename, data, { uniqueTmp: true, mode: 0o600 })
  } finally { await rmdir(lock) }
}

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
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) return null
      const data = Buffer.alloc(maxBytes + 1)
      const { bytesRead } = await file.read(data, 0, data.length, 0)
      if (bytesRead > maxBytes || BigInt(bytesRead) !== before.size) return null
      const after = await file.stat({ bigint: true })
      if (after.nlink !== 1n || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return null
      const value: unknown = JSON.parse(data.toString('utf8', 0, bytesRead))
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      const record = value as Record<string, unknown>
      if (record.version !== 1 || record.backend !== 'claude' || record.workspaceRoot !== root || record.sessionId !== sessionId ||
          typeof record.sdkSessionId !== 'string' || !uuid.test(record.sdkSessionId) ||
          typeof record.sdkCwd !== 'string' || !isAbsolute(record.sdkCwd) || typeof record.isPrivate !== 'boolean') return null
      if (await realpath(record.sdkCwd) !== record.sdkCwd) return null
      return { sdkSessionId: record.sdkSessionId, sdkCwd: record.sdkCwd, isPrivate: record.isPrivate }
    } finally { await file.close() }
  } catch { return null }
}

/** Absence is normal; an unreadable or invalid binding must block a privacy transition. */
export async function readRecoveryOwnershipStrict(workspaceRoot: string, sessionId: string) {
  const root = await realpath(workspaceRoot)
  const dir = join(resolveConfigDir(), 'sdk-recovery-ownership')
  try {
    await lstat(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  // Validate the directory even if the record is absent.
  const directory = await lstat(dir)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid recovery ownership directory')
  try {
    await lstat(join(dir, `${ownershipKey(root, sessionId)}.json`))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const record = await readRecoveryOwnership(root, sessionId)
  if (!record) throw new Error('Invalid recovery ownership')
  return record
}

/** App-produced proof of a recovery; workspace headers are not authority for adoption. */
export async function writeRecoveryReceipt(workspaceRoot: string, originalId: string, targetId: string, nonce: string, guard: () => void): Promise<void> {
  const root = await realpath(workspaceRoot)
  const dir = join(resolveConfigDir(), 'sdk-recovery-receipts')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await lstat(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid recovery receipt directory')
  await chmod(dir, 0o700)
  const data = JSON.stringify({ version: 2, root, originalId, targetId, nonce })
  if (Buffer.byteLength(data) > maxBytes) throw new Error('Recovery receipt too large')
  guard()
  atomicWriteFileSyncDurable(join(dir, `${ownershipKey(root, targetId)}.json`), data, { uniqueTmp: true, mode: 0o600 })
}

export async function hasRecoveryReceipt(workspaceRoot: string, originalId: string, targetId: string, nonce: string | undefined): Promise<boolean> {
  try {
    if (!nonce) return false
    const root = await realpath(workspaceRoot)
    const dir = join(resolveConfigDir(), 'sdk-recovery-receipts')
    const stat = await lstat(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false
    const file = await open(join(dir, `${ownershipKey(root, targetId)}.json`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const before = await file.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) return false
      const data = Buffer.alloc(maxBytes + 1)
      const { bytesRead } = await file.read(data, 0, data.length, 0)
      const after = await file.stat({ bigint: true })
      if (BigInt(bytesRead) !== before.size || after.nlink !== 1n || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return false
      const receipt = JSON.parse(data.toString('utf8', 0, bytesRead))
      return receipt?.version === 2 && receipt.root === root && receipt.originalId === originalId && receipt.targetId === targetId && receipt.nonce === nonce
    } finally { await file.close() }
  } catch { return false }
}
