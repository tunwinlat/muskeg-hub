import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const MARKER = '.branch-copy-pending'

/** Branches remain inaccessible until publication; the marker also survives a server crash. */
export class PendingBranchFiles {
  private readonly folders = new Set<string>()

  register(folder: string): void {
    // Register first, before any async work or file copy can yield to a file RPC.
    this.folders.add(folder)
    const dir = join(dirname(folder), MARKER)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new Error('Invalid pending branch marker directory')
    writeFileSync(join(dir, basename(folder)), '', { flag: 'wx', mode: 0o600 })
  }

  publish(folder: string): void {
    unlinkSync(join(dirname(folder), MARKER, basename(folder)))
    this.folders.delete(folder)
  }

  deleted(folder: string): void {
    try { unlinkSync(join(dirname(folder), MARKER, basename(folder))) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.folders.delete(folder)
  }
  has(folder: string): boolean { return this.folders.has(folder) }
  list(): string[] { return [...this.folders] }

  recover(workspaceRoot: string): void {
    const root = join(workspaceRoot, 'sessions')
    let entries
    try {
      const dir = join(root, MARKER)
      if (!lstatSync(dir).isDirectory()) throw new Error('Invalid pending branch marker directory')
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      this.folders.add(join(root, entry.name))
    }
  }
}
