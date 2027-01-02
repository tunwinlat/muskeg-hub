import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { PRIVATE_CODEX_ADMISSION_DIRECTORY } from '@craft-agent/shared/config/paths'

export interface PrivateCodexSessionIdentity {
  workspaceId: string
  registration: string
  sessionId: string
  birthId: string
}

type Claim = 'claimed' | 'spent' | 'unknown'
interface Database {
  exec(sql: string): unknown
  prepare(sql: string): {
    get(...args: string[]): unknown
    run(...args: string[]): { changes: number | bigint }
  }
  close(): void
}

const SQLITE_FILE = 'admission.sqlite'
const ID = /^[a-zA-Z0-9_-]{1,128}$/
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const schema = `
  CREATE TABLE IF NOT EXISTS session_start (
    workspace TEXT NOT NULL,
    registration TEXT NOT NULL,
    session TEXT NOT NULL,
    birth TEXT NOT NULL,
    claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0, 1)),
    PRIMARY KEY (workspace, registration, session)
  ) STRICT, WITHOUT ROWID
`
const where = 'workspace = ? AND registration = ? AND session = ? AND birth = ?'

function stat(path: string) {
  try { return lstatSync(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function openDatabase(path: string, create: boolean): Promise<Database> {
  if (process.versions.bun) {
    // Electron's Node bundle cannot resolve the Bun-only built-in at build time.
    const specifier = 'bun:sqlite'
    const { Database: BunDatabase } = await import(specifier) as typeof import('bun:sqlite')
    const db = new BunDatabase(path, { create, strict: true })
    return {
      exec: sql => db.exec(sql),
      // Bun closes cached statements with the database, releasing the NTFS handle.
      prepare: sql => db.query<unknown, string[]>(sql),
      close: () => db.close(true),
    }
  }
  const { DatabaseSync } = await import('node:sqlite')
  // The read/write path has already checked for a regular, existing database.
  return new DatabaseSync(path)
}

/** A host-profile ledger independent of transcripts, exports, and SDK IDs. */
export class PrivateCodexAdmission {
  private readonly directory: string

  constructor(profile: string) {
    this.directory = join(profile, PRIVATE_CODEX_ADMISSION_DIRECTORY)
  }

  private async withDatabase<T>(create: boolean, action: (db: Database) => T): Promise<T> {
    if (create) mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    if (!stat(this.directory)?.isDirectory()) throw new Error('Invalid private Codex admission directory')
    const path = join(this.directory, SQLITE_FILE)
    for (const name of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) {
      const entry = stat(name)
      if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('Invalid private Codex admission file')
      if (!create && name === path && !entry) throw new Error('Private Codex admission ledger is absent')
    }
    const db = await openDatabase(path, create)
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA;')
      const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      const sync = db.prepare('PRAGMA synchronous').get() as { synchronous?: number } | undefined
      if (journal?.journal_mode !== 'delete' || sync?.synchronous !== 3) throw new Error('Private Codex durability unavailable')
      return action(db)
    } finally { db.close() }
  }

  /** Call only for a newly created local session. Existing rows can never be reset. */
  async enroll(identity: PrivateCodexSessionIdentity): Promise<boolean> {
    const { workspaceId, registration, sessionId, birthId } = identity
    if (!ID.test(workspaceId) || !ID.test(sessionId) || !UUID.test(registration) || !UUID.test(birthId)) return false
    try {
      return await this.withDatabase(true, db => {
        db.exec(schema)
        const inserted = db.prepare('INSERT INTO session_start (workspace, registration, session, birth) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
          .run(workspaceId, registration, sessionId, birthId)
        return Number(inserted.changes) === 1
      })
    } catch { return false }
  }

  /** An affirmative result returns only after SQLite commits the compare-and-set. */
  async claim(identity: PrivateCodexSessionIdentity): Promise<Claim> {
    const { workspaceId, registration, sessionId, birthId } = identity
    if (!ID.test(workspaceId) || !ID.test(sessionId) || !UUID.test(registration) || !UUID.test(birthId)) return 'unknown'
    try {
      return await this.withDatabase(false, db => {
        const args = [workspaceId, registration, sessionId, birthId]
        const changed = db.prepare(`UPDATE session_start SET claimed = 1 WHERE ${where} AND claimed = 0`).run(...args)
        if (Number(changed.changes) === 1) return 'claimed'
        const row = db.prepare(`SELECT claimed FROM session_start WHERE ${where}`).get(...args) as { claimed?: number } | null
        return row?.claimed === 1 ? 'spent' : 'unknown'
      })
    } catch { return 'unknown' }
  }

  /** A read-only provenance check for an existing session in the current registration. */
  async matchesEnrollment(identity: PrivateCodexSessionIdentity): Promise<boolean> {
    const { workspaceId, registration, sessionId, birthId } = identity
    if (!ID.test(workspaceId) || !ID.test(sessionId) || !UUID.test(registration) || !UUID.test(birthId)) return false
    try {
      return await this.withDatabase(false, db => {
        const row = db.prepare(`SELECT claimed FROM session_start WHERE ${where}`)
          .get(workspaceId, registration, sessionId, birthId) as { claimed?: number } | null
        return row?.claimed === 0 || row?.claimed === 1
      })
    } catch { return false }
  }
}
