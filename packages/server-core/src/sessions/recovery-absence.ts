import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { validateSessionId } from '@craft-agent/shared/sessions'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { expandPath } from '@craft-agent/shared/utils'
import { withVerifiedReadFile } from '@craft-agent/shared/agent/core/verified-read'

/** Read the registry without loadStoredConfig's workspace-creation side effect. */
export async function getRecoveryWorkspaceRoot(workspaceId: string): Promise<string | null> {
  try {
    const config = JSON.parse(await readFile(join(CONFIG_DIR, 'config.json'), 'utf8'))
    if (!Array.isArray(config.workspaces)) return null
    const matches = config.workspaces.filter((workspace: any) => workspace?.id === workspaceId)
    if (matches.length !== 1 || typeof matches[0].rootPath !== 'string' || !matches[0].rootPath) return null
    return expandPath(matches[0].rootPath)
  } catch { return null }
}

/** Conservative evidence only: inaccessible, missing, or redirected roots are uncertain. */
export async function isSessionStorageAbsent(rootPath: string, sessionId: string, witnessId: string): Promise<boolean> {
  if (typeof sessionId !== 'string' || sessionId.length > 200 || typeof witnessId !== 'string' || witnessId.length > 200 || sessionId === witnessId) return false
  try {
    validateSessionId(sessionId)
    validateSessionId(witnessId)
    const root = await realpath(rootPath)
    const config = await lstat(join(root, 'config.json'))
    if (!config.isFile() || config.size > 1024 * 1024) return false
    const workspace = JSON.parse(await readFile(join(root, 'config.json'), 'utf8'))
    // Workspace folder IDs and the attached registry ID can differ for imported workspaces.
    if (!workspace || typeof workspace.id !== 'string' || !workspace.id) return false
    const sessions = join(root, 'sessions')
    if (await realpath(sessions) !== sessions || !(await lstat(sessions)).isDirectory()) return false
    const witnessDir = join(sessions, witnessId)
    const witnessFile = join(witnessDir, 'session.jsonl')
    const witnessIdentity = async () => {
      const dir = await lstat(witnessDir)
      const file = await lstat(witnessFile)
      if (!dir.isDirectory() || !file.isFile() || file.size === 0 ||
        await realpath(witnessDir) !== witnessDir || await realpath(witnessFile) !== witnessFile) return null
      return { dirDev: dir.dev, dirIno: dir.ino, fileDev: file.dev, fileIno: file.ino, fileSize: file.size, mtime: file.mtimeMs, ctime: file.ctimeMs }
    }
    const witnessBefore = await witnessIdentity()
    if (!witnessBefore) return false
    const headerMatches = await withVerifiedReadFile(witnessFile, async ({ handle }) => {
      const buf = Buffer.alloc(256 * 1024)
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
      const newline = buf.subarray(0, bytesRead).indexOf(10)
      if (newline < 0) return false
      const header = JSON.parse(buf.subarray(0, newline).toString('utf8'))
      return header?.id === witnessId && (header?.isPrivate === undefined || header?.isPrivate === false)
    }, { checkPath(path) { if (path !== witnessFile) throw new Error('Witness path changed') } })
    if (!headerMatches) return false
    const names = await readdir(sessions)
    if (names.includes(sessionId)) return false
    // Check the root again so a disappearing or replaced directory isn't treated as absence.
    const before = await lstat(sessions)
    try { await lstat(join(sessions, sessionId)); return false } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
    }
    const after = await lstat(sessions)
    const witnessAfter = await witnessIdentity()
    return before.dev === after.dev && before.ino === after.ino && await realpath(sessions) === sessions && !!witnessAfter &&
      witnessBefore.dirDev === witnessAfter.dirDev && witnessBefore.dirIno === witnessAfter.dirIno &&
      witnessBefore.fileDev === witnessAfter.fileDev && witnessBefore.fileIno === witnessAfter.fileIno &&
      witnessBefore.fileSize === witnessAfter.fileSize && witnessBefore.mtime === witnessAfter.mtime && witnessBefore.ctime === witnessAfter.ctime
  } catch { return false }
}
