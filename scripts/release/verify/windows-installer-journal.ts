import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export type Provider = 'antigravity' | 'muse'
type Action = 'install' | 'update' | 'rollback'
export type LocalBinding = Readonly<{
  kind: 'local'
  userSid: string
  workspace: string
  session: string
  attachment: string
}>
export type Release = Readonly<{ provider: Provider; id: string; sha256: string; publisher: string }>
export const FIXED_HELPER = Object.freeze({
  identity: 'MuskegHub.SettingsInstaller.v1',
  publisher: 'Muskeg Hub',
})

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function bindingKey(binding: LocalBinding): string | undefined {
  if (binding?.kind !== 'local') return
  const keys = [binding.userSid, binding.workspace, binding.session, binding.attachment]
  if (keys.every(key => typeof key === 'string' && /^[\w-]{1,128}$/.test(key))) return JSON.stringify(keys)
}

export class FixtureDatabase {
  readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL')
  }

  write<T>(update: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = update()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close(): void { this.db.close() }
}

type Operation = {
  id: string
  owner: string
  provider: Provider
  action: Action
  release: string | null
  expected: string | null
  phase: 'issued' | 'claimed' | 'health' | 'done' | 'abandoned'
  issued: number
  expires: number
}
type Stage = { release: string; bytes: Uint8Array }
type Activation = {
  nonce: string
  current: string
  predecessor: string | null
  state: 'ready' | 'checking' | 'unavailable'
}

interface Authority {
  now(): number
  current(binding: LocalBinding): boolean
  verifyHelper(identity: typeof FIXED_HELPER): boolean
  verifyPublisher(release: Release, bytes: Uint8Array): boolean
  admitted(release: Release): boolean
  // Supervisor evidence comes from the exact held helper, never IPC input.
  helperExited(operation: string): boolean
}

interface HelperActions {
  consent(operation: string): boolean
  payload(release: Release): Uint8Array
  afterStaging?(): void
  beforeActivationCommit?(): void
  health(nonce: string): boolean
}

// Unrouted, non-elevated fixture. SQLite stores stand-in image bytes and
// metadata without staging an executable or modifying Windows trust.
export class DurableSettingsInstaller {
  #journal: FixtureDatabase
  #catalog: readonly Release[]
  #authority: Authority
  #consentMs: number

  constructor(journal: FixtureDatabase, catalog: readonly Release[], authority: Authority, consentMs: number) {
    if (!Number.isSafeInteger(consentMs) || consentMs <= 0) throw new TypeError('Invalid consent deadline')
    this.#journal = journal
    this.#catalog = Object.freeze(catalog.map(release => Object.freeze({ ...release })))
    this.#authority = authority
    this.#consentMs = consentMs
    this.#journal.db.exec(`
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, provider TEXT NOT NULL, action TEXT NOT NULL,
        release TEXT, expected TEXT, phase TEXT NOT NULL, issued INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stages (id TEXT PRIMARY KEY, release TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS activations (
        provider TEXT PRIMARY KEY, nonce TEXT NOT NULL, current TEXT NOT NULL,
        predecessor TEXT, state TEXT NOT NULL
      );
    `)
  }

  #activation(provider: Provider): Activation | undefined {
    return this.#journal.db.prepare('SELECT nonce, current, predecessor, state FROM activations WHERE provider = ?')
      .get(provider) as Activation | undefined
  }

  #operation(id: string): Operation | undefined {
    return this.#journal.db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as Operation | undefined
  }

  #stage(id: string): Stage | undefined {
    return this.#journal.db.prepare('SELECT release, bytes FROM stages WHERE id = ?').get(id) as Stage | undefined
  }

  #release(provider: Provider, id: string): Release | undefined {
    return this.#catalog.find(entry => entry.provider === provider && entry.id === id &&
      this.#authority.admitted(entry))
  }

  status(provider: Provider): Readonly<{ nonce?: string; release?: string; available: boolean }> {
    const active = this.#activation(provider)
    const stage = active && this.#stage(active.current)
    return active && stage
      ? { nonce: active.nonce, release: stage.release, available: active.state === 'ready' &&
          !!this.#release(provider, stage.release) }
      : { available: false }
  }

  // The Settings host chooses the next entry from the compiled catalog.
  // A recovery request instead binds the nonce seen by the trusted host.
  issue(binding: LocalBinding, provider: Provider, action: Action, failedNonce?: string): string | undefined {
    const owner = bindingKey(binding)
    if (!owner || !this.#authority.current(binding) || (provider !== 'antigravity' && provider !== 'muse')) return
    if (action !== 'install' && action !== 'update' && action !== 'rollback') return
    return this.#journal.write(() => {
      const activation = this.#activation(provider)
      const current = activation && this.#stage(activation.current)
      let release: Release | undefined
      if (action === 'rollback') {
        if (!activation || activation.nonce !== failedNonce || activation.state === 'ready') return
        if (activation.state === 'checking' && !this.#authority.helperExited(activation.current)) return
      } else {
        if (action === 'install' ? !!activation : !current || activation?.state !== 'ready') return
        const releases = this.#catalog.filter(entry => entry.provider === provider)
        const index = current ? releases.findIndex(entry => entry.id === current.release) : -1
        if (current && index < 0) return
        const next = releases[index + 1]
        release = next && this.#release(provider, next.id)
        if (!release || failedNonce !== undefined) return
      }
      const now = this.#authority.now()
      if (!Number.isSafeInteger(now) || !Number.isSafeInteger(now + this.#consentMs)) return
      const id = randomUUID()
      this.#journal.db.prepare('INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, owner, provider, action, release?.id ?? null, activation?.nonce ?? null, 'issued', now, now + this.#consentMs)
      return id
    })
  }

  #current(operation: Operation, binding: LocalBinding): boolean {
    const now = this.#authority.now()
    return operation.owner === bindingKey(binding) && this.#authority.current(binding) &&
      Number.isSafeInteger(now) && now >= operation.issued && now < operation.expires
  }

  #finish(id: string): void {
    this.#journal.db.prepare("UPDATE operations SET phase = 'done' WHERE id = ?").run(id)
  }

  run(id: string, binding: LocalBinding, helper: HelperActions): string {
    const operation = this.#operation(id)
    if (!operation || operation.phase !== 'issued' || !this.#current(operation, binding) ||
        (this.#activation(operation.provider)?.nonce ?? null) !== operation.expected ||
        !this.#authority.verifyHelper(FIXED_HELPER)) return 'refused'
    const claimed = this.#journal.write(() => {
      const current = this.#operation(id)
      if (current?.phase !== 'issued' || !this.#current(current, binding) ||
          (this.#activation(current.provider)?.nonce ?? null) !== current.expected) return false
      this.#journal.db.prepare("UPDATE operations SET phase = 'claimed' WHERE id = ?").run(id)
      return true
    })
    if (!claimed) return 'refused'
    if (!helper.consent(id)) {
      this.#journal.write(() => this.#finish(id))
      return 'consent-cancelled'
    }
    if (operation.action === 'rollback') return this.#settle(operation, binding, operation.expected!, false)

    const release = operation.release && this.#release(operation.provider, operation.release)
    if (!release || !this.#current(operation, binding)) {
      this.#journal.write(() => this.#finish(id))
      return 'refused'
    }
    const bytes = Uint8Array.from(helper.payload(release))
    if (bytes.byteLength > 64 * 1024 || sha256(bytes) !== release.sha256 ||
        !this.#authority.verifyPublisher(release, bytes)) {
      this.#journal.write(() => this.#finish(id))
      return 'verification-failed'
    }
    this.#journal.write(() => {
      this.#journal.db.prepare('INSERT INTO stages VALUES (?, ?, ?)').run(id, release.id, bytes)
    })
    helper.afterStaging?.()
    const nonce = this.#journal.write(() => {
      const previous = this.#activation(operation.provider)
      if (!this.#current(operation, binding) || (previous?.nonce ?? null) !== operation.expected ||
          !this.#release(operation.provider, release.id)) {
        this.#finish(id)
        this.#journal.db.prepare('DELETE FROM stages WHERE id = ?').run(id)
        return
      }
      const activation = randomUUID()
      this.#journal.db.prepare('INSERT OR REPLACE INTO activations VALUES (?, ?, ?, ?, ?)')
        .run(operation.provider, activation, id, previous?.current ?? null, 'checking')
      this.#journal.db.prepare("UPDATE operations SET phase = 'health' WHERE id = ?").run(id)
      helper.beforeActivationCommit?.()
      return activation
    })
    return nonce ? this.#settle(operation, binding, nonce, helper.health(nonce)) : 'refused'
  }

  #settle(operation: Operation, binding: LocalBinding, nonce: string, healthy: boolean): string {
    return this.#journal.write(() => {
      const active = this.#activation(operation.provider)
      const expectedPhase = operation.action === 'rollback' ? 'claimed' : 'health'
      if (!active || active.nonce !== nonce || active.state === 'ready' ||
          this.#operation(operation.id)?.phase !== expectedPhase || !this.#current(operation, binding)) {
        this.#finish(operation.id)
        return 'refused'
      }
      this.#finish(operation.id)
      if (healthy) {
        const stage = this.#stage(active.current)
        const release = stage && this.#release(operation.provider, stage.release)
        if (stage && release && sha256(stage.bytes) === release.sha256 &&
            this.#authority.verifyPublisher(release, stage.bytes)) {
          this.#journal.db.prepare("UPDATE activations SET state = 'ready' WHERE provider = ?")
            .run(operation.provider)
          return 'activated'
        }
      }
      const predecessor = active.predecessor && this.#stage(active.predecessor)
      const release = predecessor && this.#release(operation.provider, predecessor.release)
      if (!predecessor || !release || sha256(predecessor.bytes) !== release.sha256 ||
          !this.#authority.verifyPublisher(release, predecessor.bytes)) {
        this.#journal.db.prepare("UPDATE activations SET state = 'unavailable' WHERE provider = ?")
          .run(operation.provider)
        return 'unavailable'
      }
      this.#journal.db.prepare('INSERT OR REPLACE INTO activations VALUES (?, ?, ?, ?, ?)')
        .run(operation.provider, randomUUID(), active.predecessor, null, 'ready')
      return 'rolled-back'
    })
  }

  // Remove only uncommitted fixture bytes from the exact ended helper.
  cleanAbandoned(id: string, binding: LocalBinding): boolean {
    if (!this.#authority.helperExited(id)) return false
    return this.#journal.write(() => {
      const operation = this.#operation(id)
      if (!operation || operation.phase !== 'claimed' || operation.owner !== bindingKey(binding) ||
          !this.#authority.current(binding)) return false
      if (this.#journal.db.prepare('SELECT 1 FROM activations WHERE current = ? OR predecessor = ?').get(id, id)) {
        return false
      }
      this.#journal.db.prepare('DELETE FROM stages WHERE id = ?').run(id)
      this.#journal.db.prepare("UPDATE operations SET phase = 'abandoned' WHERE id = ?").run(id)
      return true
    })
  }
}
