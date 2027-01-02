import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { PRIVATE_CODEX_ADMISSION_DIRECTORY } from '@craft-agent/shared/config/paths'

/** Values are resolved by the host, never supplied as authority by a client. */
export interface PrivateMuseIdentity {
  workspaceId: string
  registration: string
  sessionId: string
  birthId: string
  connectionSlug: string
  model: string
  approvalIdentity: string
}

type Claim = 'claimed' | 'spent' | 'unknown'
type Evidence = 'present' | 'absent' | 'unknown'
interface Database {
  exec(sql: string): unknown
  prepare(sql: string): {
    get(...args: string[]): unknown
    run(...args: string[]): { changes: number | bigint }
  }
  close(): void
}

const ID = /^[a-zA-Z0-9_-]{1,128}$/
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const validId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)
const validUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)
const validText = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0')
function valid(i: PrivateMuseIdentity): boolean {
  return !!i && validId(i.workspaceId) && validId(i.sessionId) && validUuid(i.registration) && validUuid(i.birthId)
    && validText(i.connectionSlug) && validText(i.model) && validText(i.approvalIdentity)
}
function args(i: PrivateMuseIdentity): string[] {
  return [i.workspaceId, i.registration, i.sessionId, i.birthId, i.connectionSlug, i.model, i.approvalIdentity]
}
const where = 'workspace = ? AND registration = ? AND session = ? AND birth = ? AND connection = ? AND model = ? AND approval = ?'
const schema = `
  CREATE TABLE IF NOT EXISTS workspace_floor (workspace TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS muse_start (
    workspace TEXT NOT NULL, registration TEXT NOT NULL, session TEXT NOT NULL,
    birth TEXT NOT NULL, connection TEXT NOT NULL, model TEXT NOT NULL, approval TEXT NOT NULL,
    claimed INTEGER NOT NULL DEFAULT 0 CHECK (claimed IN (0, 1)),
    PRIMARY KEY (workspace, session)
  ) STRICT, WITHOUT ROWID;
`

function stat(path: string) {
  try { return lstatSync(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
}

async function openDatabase(path: string, create: boolean): Promise<Database> {
  if (process.versions.bun) {
    const specifier = 'bun:sqlite'
    const { Database: BunDatabase } = await import(specifier) as typeof import('bun:sqlite')
    const db = new BunDatabase(path, { create, strict: true })
    return { exec: sql => db.exec(sql), prepare: sql => db.query<unknown, string[]>(sql), close: () => db.close(true) }
  }
  const { DatabaseSync } = await import('node:sqlite')
  return new DatabaseSync(path)
}

/** Separate host-profile lane; callers must independently enforce fresh-session provenance. */
export class PrivateMuseAdmission {
  private readonly directory: string
  constructor(profile: string) { this.directory = join(profile, PRIVATE_CODEX_ADMISSION_DIRECTORY) }

  private async withDatabase<T>(create: boolean, action: (db: Database) => T): Promise<T> {
    if (create) mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    if (!stat(this.directory)?.isDirectory()) throw new Error('Invalid private Muse admission directory')
    const path = join(this.directory, 'muse-admission.sqlite')
    for (const name of [path, `${path}-journal`, `${path}-wal`, `${path}-shm`]) {
      const entry = stat(name)
      if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('Invalid private Muse admission file')
      if (!create && name === path && !entry) throw new Error('Private Muse admission ledger is absent')
    }
    const db = await openDatabase(path, create)
    try {
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA;')
      const journal = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined
      const sync = db.prepare('PRAGMA synchronous').get() as { synchronous?: number } | undefined
      if (journal?.journal_mode !== 'delete' || sync?.synchronous !== 3) throw new Error('Private Muse durability unavailable')
      return action(db)
    } finally { db.close() }
  }

  /** Before publication, and only for a new local session; no repair or reset. */
  async enroll(identity: PrivateMuseIdentity): Promise<boolean> {
    if (!valid(identity)) return false
    try {
      return await this.withDatabase(true, db => {
        db.exec('BEGIN IMMEDIATE')
        try {
          const version = db.prepare('PRAGMA user_version').get() as { user_version?: number } | null
          if (version?.user_version === 0) {
            const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get()
            if (existing) throw new Error('Incomplete private Muse ledger')
            db.exec(schema)
            db.exec('PRAGMA user_version = 1')
          } else if (version?.user_version !== 1) throw new Error('Unsupported private Muse ledger')
          const floor = db.prepare('SELECT workspace FROM workspace_floor WHERE workspace = ?').get(identity.workspaceId)
          const previous = db.prepare('SELECT session FROM muse_start WHERE workspace = ? LIMIT 1').get(identity.workspaceId)
          if (!floor && previous) throw new Error('Missing private Muse floor')
          db.prepare('INSERT INTO workspace_floor (workspace) VALUES (?) ON CONFLICT DO NOTHING').run(identity.workspaceId)
          const inserted = db.prepare('INSERT INTO muse_start (workspace, registration, session, birth, connection, model, approval) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(...args(identity))
          if (Number(inserted.changes) !== 1) { db.exec('ROLLBACK'); return false }
          db.exec('COMMIT')
          return true
        } catch (error) { try { db.exec('ROLLBACK') } catch {} throw error }
      })
    } catch { return false }
  }

  /** Only claimed permits dispatch; failures and partial/mismatched snapshots are unknown. */
  async claim(identity: PrivateMuseIdentity): Promise<Claim> {
    if (!valid(identity)) return 'unknown'
    try {
      return await this.withDatabase(false, db => {
        const changed = db.prepare(`UPDATE muse_start SET claimed = 1 WHERE ${where} AND claimed = 0 AND EXISTS (SELECT 1 FROM workspace_floor WHERE workspace = muse_start.workspace)`).run(...args(identity))
        if (Number(changed.changes) === 1) return 'claimed'
        const row = db.prepare(`SELECT claimed FROM muse_start WHERE ${where} AND EXISTS (SELECT 1 FROM workspace_floor WHERE workspace = muse_start.workspace)`).get(...args(identity)) as { claimed?: number } | null
        return row?.claimed === 1 ? 'spent' : 'unknown'
      })
    } catch { return 'unknown' }
  }

  async matchesEnrollment(identity: PrivateMuseIdentity): Promise<boolean> {
    if (!valid(identity)) return false
    try {
      return await this.withDatabase(false, db => {
        const row = db.prepare(`SELECT claimed FROM muse_start WHERE ${where} AND EXISTS (SELECT 1 FROM workspace_floor WHERE workspace = muse_start.workspace)`).get(...args(identity)) as { claimed?: number } | null
        return row?.claimed === 0 || row?.claimed === 1
      })
    } catch { return false }
  }

  /** Combine with the strict workspace file/header scan under the publication lock. */
  async workspaceEvidence(workspaceId: string): Promise<Evidence> {
    if (!validId(workspaceId)) return 'unknown'
    try {
      if (!stat(join(this.directory, '..'))?.isDirectory()) return 'unknown'
      const dir = stat(this.directory)
      if (!dir) return 'absent'
      if (!dir.isDirectory()) return 'unknown'
      const path = join(this.directory, 'muse-admission.sqlite')
      if (!stat(path)) {
        for (const suffix of ['-journal', '-wal', '-shm']) if (stat(path + suffix)) return 'unknown'
        return 'absent'
      }
      return await this.withDatabase(false, db => {
        const version = db.prepare('PRAGMA user_version').get() as { user_version?: number } | null
        if (version?.user_version !== 1) return 'unknown'
        const integrity = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | null
        if (integrity?.quick_check !== 'ok') return 'unknown'
        db.prepare('SELECT workspace, registration, session, birth, connection, model, approval, claimed FROM muse_start LIMIT 0').get()
        const floor = db.prepare('SELECT workspace FROM workspace_floor WHERE workspace = ?').get(workspaceId)
        const previous = db.prepare('SELECT session FROM muse_start WHERE workspace = ? LIMIT 1').get(workspaceId)
        return floor ? 'present' : previous ? 'unknown' : 'absent'
      })
    } catch { return 'unknown' }
  }
}
