import { createHash, randomUUID } from 'node:crypto'

type Provider = 'antigravity' | 'muse'
type Action = 'install' | 'update'

export type CatalogRelease = Readonly<{
  provider: Provider
  id: string
  version: string
  size: number
  sha256: string
}>

interface Catalog {
  desired(provider: Provider): CatalogRelease | undefined
  admissible(provider: Provider, id: string): CatalogRelease | undefined
}

type Request = Readonly<{
  id: string
  provider: Provider
  action: Action
  releaseId: string
  expectedGeneration: number
}>

type Status = Readonly<{
  generation: number
  releaseId?: string
  version?: string
  requestId?: string
  available: boolean
}>

type Reply = 'activated' | 'consent-cancelled' | 'verification-failed' | 'refused' | 'busy'

interface InstallerAdapter {
  status(provider: Provider): Status
  apply(request: Request): Promise<Reply>
}

type Intent = Readonly<{ provider: Provider; action: Action }>

function isIntent(input: unknown): input is Intent {
  if (!input || typeof input !== 'object' || Reflect.ownKeys(input).length !== 2 ||
      !Object.hasOwn(input, 'provider') || !Object.hasOwn(input, 'action')) return false
  const { provider, action } = input as Partial<Intent>
  return (provider === 'antigravity' || provider === 'muse') && (action === 'install' || action === 'update')
}

function applicable(action: Action, active: Status): boolean {
  return action === 'install' ? active.releaseId === undefined : active.releaseId !== undefined
}

// Settings exposes one action. The host chooses the catalog entry and emits
// a fixed request. The prototype has no renderer, elevation or install IPC.
export class SettingsRuntimeInstaller {
  #catalog: Catalog
  #installer: InstallerAdapter
  #canInstall: (provider: Provider) => boolean

  constructor(catalog: Catalog, installer: InstallerAdapter, canInstall: (provider: Provider) => boolean) {
    this.#catalog = catalog
    this.#installer = installer
    this.#canInstall = canInstall
  }

  status(provider: Provider): Status {
    return this.#installer.status(provider)
  }

  async request(input: unknown): Promise<Reply | 'interrupted' | 'already-current'> {
    if (!isIntent(input)) return 'refused'
    const { provider, action } = input
    if (!this.#canInstall(provider)) return 'refused'
    const current = this.status(provider)
    const desired = this.#catalog.desired(provider)
    if (!desired || desired.provider !== provider) return 'refused'
    if (current.available && current.releaseId === desired.id) return 'already-current'
    if (!applicable(action, current)) return 'refused'
    const request: Request = Object.freeze({
      id: randomUUID(), provider, action, releaseId: desired.id, expectedGeneration: current.generation,
    })
    try {
      const reply = await this.#installer.apply(request)
      if (reply !== 'activated') return reply
    } catch {
      // The installer may have committed before the reply was interrupted.
      // Reconcile this request against the activation record without retrying.
    }
    const observed = this.status(provider)
    return observed.available && observed.requestId === request.id &&
      observed.releaseId === request.releaseId ? 'activated' : 'interrupted'
  }
}

type Staged = Readonly<{ releaseId: string; protectedRoot: boolean; bytes: Uint8Array }>
type Active = Readonly<{
  generation: number
  requestId: string
  current: Staged
  previous?: Staged
  failed: boolean
}>

interface Fixture {
  consent(request: Request): Promise<'allowed' | 'cancelled'>
  stage(release: CatalogRelease): Promise<Staged>
  afterCommit?(request: Request): void
}

function matches(staged: Staged, release: CatalogRelease | undefined): boolean {
  return !!release && staged.protectedRoot && staged.releaseId === release.id &&
    staged.bytes.byteLength === release.size &&
    createHash('sha256').update(staged.bytes).digest('hex') === release.sha256
}

// Non-elevated test double. A generation-checked Map replacement represents
// the privileged installer's future durable pointer transaction.
export class SyntheticRuntimeInstaller implements InstallerAdapter {
  #active = new Map<Provider, Active>()
  #busy = new Set<Provider>()
  #catalog: Catalog
  #fixture: Fixture

  constructor(catalog: Catalog, fixture: Fixture) {
    this.#catalog = catalog
    this.#fixture = fixture
  }

  status(provider: Provider): Status {
    const record = this.#active.get(provider)
    if (!record) return { generation: 0, available: false }
    const release = this.#catalog.admissible(provider, record.current.releaseId)
    return {
      generation: record.generation,
      releaseId: record.current.releaseId,
      version: release?.version,
      requestId: record.requestId,
      available: !record.failed && !!release,
    }
  }

  async apply(request: Request): Promise<Reply> {
    const { provider, action, releaseId, expectedGeneration } = request
    const previous = this.#active.get(provider)
    const present = this.status(provider)
    if (this.#busy.has(provider)) return 'busy'
    if (present.generation !== expectedGeneration || !applicable(action, present) ||
        this.#catalog.desired(provider)?.id !== releaseId) return 'refused'
    const release = this.#catalog.admissible(provider, releaseId)
    if (!release || release.provider !== provider) return 'refused'
    this.#busy.add(provider)
    try {
      if (await this.#fixture.consent(request) !== 'allowed') return 'consent-cancelled'
      const staged = await this.#fixture.stage(release)
      // Hold the copied fixture image across validation and activation.
      const image = { ...staged, bytes: Uint8Array.from(staged.bytes) }
      const admitted = this.#catalog.admissible(provider, releaseId)
      if (!admitted || admitted.provider !== provider || !matches(image, admitted)) return 'verification-failed'
      if (this.#catalog.desired(provider)?.id !== releaseId ||
          this.#active.get(provider) !== previous) return 'refused'
      this.#active.set(provider, {
        generation: expectedGeneration + 1, requestId: request.id, current: image,
        previous: previous?.failed ? undefined : previous?.current,
        failed: false,
      })
      this.#fixture.afterCommit?.(request)
      return 'activated'
    } finally {
      this.#busy.delete(provider)
    }
  }

  // Trusted recovery notification tied to the activation that failed.
  reportUnhealthy(provider: Provider, requestId: string): 'rolled-back' | 'unavailable' | 'refused' {
    const record = this.#active.get(provider)
    if (!record || record.requestId !== requestId || this.#busy.has(provider)) return 'refused'
    const { previous } = record
    const release = previous && this.#catalog.admissible(provider, previous.releaseId)
    if (!previous || !release || release.provider !== provider || !matches(previous, release)) {
      this.#active.set(provider, { ...record, generation: record.generation + 1, failed: true })
      return 'unavailable'
    }
    this.#active.set(provider, {
      generation: record.generation + 1, requestId: randomUUID(), current: previous, failed: false,
    })
    return 'rolled-back'
  }
}
