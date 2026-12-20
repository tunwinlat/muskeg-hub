/**
 * Stage files for the browser tool's `uploadFile`.
 *
 * Chromium opens an upload by path when the page submits, long after any check of that path, and
 * the agent that asked for the upload can often write into the folders it named. So the browser is
 * never handed the agent's path. Each file is read through the verified handle
 * (`withValidatedFile`: protected-path rules, symlink and hardlink checks, no path lookup between
 * the check and the bytes) and copied into a fresh private folder. The browser gets the copy.
 * File modes alone do not prevent an agent running as the same user from modifying the copy.
 *
 * This module has no Electron imports so it can be tested on its own.
 */
import { randomUUID } from 'node:crypto'
import { createWriteStream, rmSync, type Stats } from 'node:fs'
import { lstat, mkdir, opendir, readdir, rm, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { BROWSER_UPLOAD_STAGING_DIRECTORY, CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { browserUploadConfigDirectory, isAmbiguousWindowsReadPath, resolveThroughExistingAncestor } from '@craft-agent/shared/agent/core/protected-paths'
import { withValidatedFile } from '@craft-agent/server-core/handlers'

/** How long a staged copy lives when nothing disposes it first. */
export const STAGED_UPLOAD_TTL_MS = 30 * 60_000
export const STAGED_UPLOAD_FILE_LIMIT = 100 * 1024 * 1024
export const STAGED_UPLOAD_TOTAL_LIMIT = 250 * 1024 * 1024
export const STAGED_UPLOAD_COUNT_LIMIT = 100

const ENTRY_NAME = /^upload-([1-9][0-9]{0,9})-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const UNSAFE_ROOT = 'Browser upload staging directory is unsafe'
const uid = process.getuid?.()

function ownedPrivateDirectory(stats: Stats): boolean {
  return stats.isDirectory() && (uid === undefined || (stats.uid === uid && (stats.mode & 0o777) === 0o700))
}

async function stagingDirectory(configDir: string): Promise<string> {
  if (!isAbsolute(configDir) || (process.platform === 'win32' && isAmbiguousWindowsReadPath(configDir))) {
    throw new Error(UNSAFE_ROOT)
  }
  const config = browserUploadConfigDirectory(configDir)
  if (dirname(config) === config || resolveThroughExistingAncestor(config) !== config ||
    !(await lstat(config)).isDirectory()) throw new Error(UNSAFE_ROOT)
  // Resolve ordinary profile aliases, then use the same physical path for writes and Chromium.
  // Refuse parents other users can replace. A trusted sticky parent (such as /tmp) protects its
  // user-owned children. On Windows the profile relies on its filesystem ACL.
  if (uid !== undefined) {
    const ancestors = [config]
    for (let parent = dirname(config); ; parent = dirname(parent)) {
      ancestors.push(parent)
      if (dirname(parent) === parent) break
    }
    for (const parent of ancestors.reverse()) {
      const stats = await lstat(parent)
      if (!stats.isDirectory() || (stats.uid !== uid && stats.uid !== 0) ||
        ((stats.mode & 0o022) !== 0 && (stats.mode & 0o1000) === 0)) {
        throw new Error(UNSAFE_ROOT)
      }
      if ((stats.mode & 0o077) === 0) break
    }
  }
  const root = join(config, BROWSER_UPLOAD_STAGING_DIRECTORY)
  try {
    await mkdir(root, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!ownedPrivateDirectory(await lstat(root))) throw new Error(UNSAFE_ROOT)
  return root
}

function processMayBeAlive(pid: number): boolean {
  if (pid > 0x7fffffff) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM, PID reuse and unsupported process probes all err on the side of retention.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function pruneStaleEntries(root: string): Promise<void> {
  const cutoff = Date.now() - STAGED_UPLOAD_TTL_MS
  for await (const item of await opendir(root)) {
    const match = ENTRY_NAME.exec(item.name)
    if (!item.isDirectory() || !match || processMayBeAlive(Number(match[1]))) continue
    const entry = join(root, item.name)
    try {
      const stats = await lstat(entry)
      if (!ownedPrivateDirectory(stats) || stats.mtimeMs > cutoff) continue
      // Check the exact layout written by this module. Use unlink/rmdir only, so even an
      // unexpected tree is never recursively removed during crash cleanup.
      const children = await readdir(entry)
      if (children.length > STAGED_UPLOAD_COUNT_LIMIT) continue
      const files: string[] = []
      const folders: string[] = []
      for (const child of children) {
        if (!/^(0|[1-9][0-9]?)$/.test(child)) break
        const folder = join(entry, child)
        if (!ownedPrivateDirectory(await lstat(folder))) break
        const names = await readdir(folder)
        if (names.length > 1) break
        if (names.length === 1) {
          const file = join(folder, names[0]!)
          const metadata = await lstat(file)
          if (!metadata.isFile() || metadata.nlink !== 1 ||
            (uid !== undefined && (metadata.uid !== uid || (metadata.mode & 0o777) !== 0o600))) break
          files.push(file)
        }
        folders.push(folder)
      }
      if (folders.length !== children.length) continue
      for (const file of files) await unlink(file)
      for (const folder of folders) await rmdir(folder)
      await rmdir(entry)
    } catch { /* another instance pruned it, or the entry cannot be verified or removed */ }
  }
}

export interface StagedUpload {
  /** The private copies, in the order requested. */
  paths: string[]
  /** Delete the copies. Safe to call more than once. */
  dispose(): Promise<void>
}

export interface StageOptions {
  /** Test hook: runs between the check and the open of each file, where a swap would land. */
  authorize?: (path: string) => Promise<void>
  /** Delete the copies after this long if nothing disposed them (default 30 minutes). */
  ttlMs?: number
  /** Called when copies are disposed, including expiry. */
  onDispose?: () => void
  /** Synthetic profile override for tests. */
  configDir?: string
}

// Copies still on disk, removed synchronously if the process exits before a dispose.
const live = new Set<string>()
let exitHookInstalled = false
function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const dir of live) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  })
}

/** The name the page sees: the requested file's name without separators, control or reserved characters. */
function uploadName(requested: string): string {
  const name = basename(requested.replace(/\\/g, '/')).replace(/[\u0000-\u001f<>:"|?*]/g, '_').slice(0, 200)
  return name && name !== '.' && name !== '..' ? name : 'upload'
}

/**
 * Copy each requested file into a new private folder under the active profile's reserved
 * staging directory and return the copies.
 * A path that is protected, not allowed, hardlinked to a protected file or swapped after its check
 * rejects the whole call and leaves nothing behind.
 */
export async function stageUploadFiles(
  requested: readonly string[],
  allowedDirs: string[],
  options: StageOptions = {},
): Promise<StagedUpload> {
  if (requested.length > STAGED_UPLOAD_COUNT_LIMIT) throw new Error('Too many upload files')
  installExitHook()
  const staging = await stagingDirectory(options.configDir ?? CONFIG_DIR)
  await pruneStaleEntries(staging)
  const root = join(staging, `upload-${process.pid}-${randomUUID()}`)
  await mkdir(root, { mode: 0o700 })
  live.add(root)
  let disposal: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const dispose = () => {
    if (timer) clearTimeout(timer)
    disposal ??= rm(root, { recursive: true, force: true })
      .then(() => { live.delete(root) })
      .finally(() => { options.onDispose?.() })
    return disposal
  }
  try {
    const paths: string[] = []
    let total = 0
    for (const [index, path] of requested.entries()) {
      // One folder per file, so two files with the same name do not collide
      const folder = join(root, String(index))
      await mkdir(folder, { mode: 0o700 })
      const copy = join(folder, uploadName(path))
      try {
        await withValidatedFile(path, allowedDirs, async ({ handle, stats }) => {
          if (stats.size > BigInt(Math.min(STAGED_UPLOAD_FILE_LIMIT, STAGED_UPLOAD_TOTAL_LIMIT - total))) {
            throw new Error('Upload size limit exceeded')
          }
          let fileBytes = 0
          const limit = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              fileBytes += chunk.length
              total += chunk.length
              if (fileBytes > STAGED_UPLOAD_FILE_LIMIT || total > STAGED_UPLOAD_TOTAL_LIMIT) {
                callback(new Error('Upload size limit exceeded'))
              } else callback(null, chunk)
            },
          })
          await pipeline(
            handle.createReadStream({ start: 0, autoClose: false }),
            limit,
            createWriteStream(copy, { flags: 'wx', mode: 0o600 }),
          )
        }, options.authorize)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`File not found: ${path}`)
        throw error
      }
      paths.push(copy)
    }
    timer = setTimeout(() => { void dispose().catch(() => {}) }, options.ttlMs ?? STAGED_UPLOAD_TTL_MS)
    timer.unref?.()
    return { paths, dispose }
  } catch (error) {
    await dispose().catch(() => {})
    throw error
  }
}
