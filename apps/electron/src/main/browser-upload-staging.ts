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
import { createWriteStream, rmSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { withValidatedFile } from '@craft-agent/server-core/handlers'

/** How long a staged copy lives when nothing disposes it first. */
export const STAGED_UPLOAD_TTL_MS = 30 * 60_000
export const STAGED_UPLOAD_FILE_LIMIT = 100 * 1024 * 1024
export const STAGED_UPLOAD_TOTAL_LIMIT = 250 * 1024 * 1024
export const STAGED_UPLOAD_COUNT_LIMIT = 100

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
 * Copy each requested file into a new private folder under `tempRoot` and return the copies.
 * A path that is protected, not allowed, hardlinked to a protected file or swapped after its check
 * rejects the whole call and leaves nothing behind.
 */
export async function stageUploadFiles(
  requested: readonly string[],
  allowedDirs: string[],
  tempRoot: string,
  options: StageOptions = {},
): Promise<StagedUpload> {
  if (requested.length > STAGED_UPLOAD_COUNT_LIMIT) throw new Error('Too many upload files')
  installExitHook()
  const root = await mkdtemp(join(tempRoot, 'muskeg-upload-'))
  live.add(root)
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const dispose = async () => {
    if (disposed) return
    disposed = true
    if (timer) clearTimeout(timer)
    try {
      await rm(root, { recursive: true, force: true })
      live.delete(root)
    } finally {
      options.onDispose?.()
    }
  }
  try {
    await chmod(root, 0o700) // mkdtemp already does this on POSIX; be explicit
    const paths: string[] = []
    let total = 0
    for (const [index, path] of requested.entries()) {
      // One folder per file, so two files with the same name do not collide
      const folder = join(root, String(index))
      await mkdir(folder, { mode: 0o700 })
      const copy = join(folder, uploadName(path))
      try {
        await withValidatedFile(path, allowedDirs, async ({ handle }) => {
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
