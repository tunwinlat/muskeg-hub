import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import {
  inspectWindowsDirectExecutable,
  isWindowsDirectApproval,
  isWindowsDirectProvider,
  sameWindowsDirectApproval,
  WINDOWS_DIRECT_PROVIDERS,
  type WindowsDirectApproval,
  type WindowsDirectProvider,
} from '@craft-agent/shared/agent/windows-direct-trust'
import { atomicWriteFileSync } from '@craft-agent/shared/utils'
import type { WindowsDirectTrustStatus } from '../../shared/renderer-transport'

const MAX_RECEIPT = 8192

interface TrustStoreCrypto {
  encrypt(text: string): Promise<Buffer>
  decrypt(bytes: Buffer): Promise<string>
}

/** DPAPI-sealed, local Electron profile settings. Each provider has an independent approval. */
export class DesktopWindowsDirectTrustStore {
  private readonly observed = new Map<WindowsDirectProvider, { record: WindowsDirectApproval; sealed: string }>()

  constructor(private readonly profileDir: string, private readonly crypto: TrustStoreCrypto) {}

  private path(provider: WindowsDirectProvider): string {
    return join(this.profileDir, `windows-direct-${provider}.approval`)
  }

  private load(provider: WindowsDirectProvider): string | undefined {
    try {
      const path = this.path(provider)
      const named = lstatSync(path)
      if (!named.isFile() || named.size > MAX_RECEIPT) return
      const fd = openSync(path, 'r')
      try {
        const file = fstatSync(fd)
        if (!file.isFile() || file.size > MAX_RECEIPT || file.dev !== named.dev || file.ino !== named.ino) return
        const bytes = Buffer.alloc(MAX_RECEIPT + 1)
        const size = readSync(fd, bytes, 0, bytes.length, 0)
        if (size > 0 && size === file.size && size <= MAX_RECEIPT) return bytes.toString('ascii', 0, size)
      } finally { closeSync(fd) }
    } catch { return undefined }
  }

  async read(provider: WindowsDirectProvider): Promise<WindowsDirectApproval | undefined> {
    const sealed = this.load(provider)
    const prior = this.observed.get(provider)
    if (prior && prior.sealed === sealed) return prior.record
    this.observed.delete(provider)
    if (!sealed || !/^[A-Za-z0-9+/]+={0,2}$/.test(sealed)) return
    try {
      const value: unknown = JSON.parse(await this.crypto.decrypt(Buffer.from(sealed, 'base64')))
      if (!isWindowsDirectApproval(value, provider) || this.load(provider) !== sealed) return
      const record = Object.freeze(value)
      this.observed.set(provider, { record, sealed })
      return record
    } catch { return undefined }
  }

  snapshot(provider: WindowsDirectProvider): WindowsDirectApproval | undefined {
    return this.observed.get(provider)?.record
  }

  isCurrent(provider: WindowsDirectProvider, record: WindowsDirectApproval): boolean {
    const observed = this.observed.get(provider)
    return !!observed && sameWindowsDirectApproval(observed.record, record) && observed.sealed === this.load(provider)
  }

  async save(provider: WindowsDirectProvider, record: WindowsDirectApproval, current: () => boolean): Promise<void> {
    if (!isWindowsDirectApproval(record, provider)) throw new Error('Invalid Windows provider approval')
    const sealed = (await this.crypto.encrypt(JSON.stringify(record))).toString('base64')
    if (!sealed || sealed.length > MAX_RECEIPT || !current()) throw new Error('Windows provider approval expired')
    mkdirSync(this.profileDir, { recursive: true })
    atomicWriteFileSync(this.path(provider), sealed, { mode: 0o600 })
    this.observed.set(provider, { record, sealed })
  }

  revoke(provider: WindowsDirectProvider): void {
    mkdirSync(this.profileDir, { recursive: true })
    atomicWriteFileSync(this.path(provider), '', { mode: 0o600 })
    this.observed.delete(provider)
  }
}

export interface WindowsDirectTrustDialogs {
  choose(webContentsId: number, provider: Exclude<WindowsDirectProvider, 'codex'>): Promise<string | undefined>
  bundledCodex(): string | undefined
  confirm(webContentsId: number, provider: WindowsDirectProvider, executable: string, digest: string): Promise<boolean>
}

/** Only the verified local renderer transport can call this main-owned picker. */
export class DesktopWindowsDirectTrust {
  private readonly picking = new Set<WindowsDirectProvider>()
  private readonly revoked = new Map<WindowsDirectProvider, object>()

  constructor(
    private readonly store: DesktopWindowsDirectTrustStore,
    private readonly dialogs: WindowsDirectTrustDialogs,
    private readonly inspect = inspectWindowsDirectExecutable,
  ) {}

  async invoke(webContentsId: number, current: () => boolean, action: unknown, input: unknown): Promise<WindowsDirectTrustStatus[]> {
    if (!current()) throw new Error('Windows provider approval unavailable')
    if (action === 'list' && input === undefined) return this.list(current)
    if (!isWindowsDirectProvider(input) || (action !== 'select' && action !== 'revoke')) {
      throw new Error('Invalid Windows provider approval request')
    }
    const provider = input
    if (action === 'revoke') {
      this.store.revoke(provider)
      this.revoked.set(provider, {})
      return this.list(current)
    }
    if (this.picking.has(provider)) throw new Error('Windows provider approval already in progress')
    this.picking.add(provider)
    const revision = this.revoked.get(provider)
    const eligible = () => current() && this.revoked.get(provider) === revision
    try {
      const path = provider === 'codex' ? this.dialogs.bundledCodex() : await this.dialogs.choose(webContentsId, provider)
      if (!path) return this.list(current)
      if (!eligible()) throw new Error('Windows provider approval expired')
      const fingerprint = await this.inspect(path, provider)
      if (!fingerprint || !eligible()) throw new Error('Windows provider executable unavailable')
      const approved = await this.dialogs.confirm(webContentsId, provider, fingerprint.executable, fingerprint.digest)
      if (!approved) return this.list(current)
      if (!eligible()) throw new Error('Windows provider approval expired')
      const verified = await this.inspect(path, provider)
      if (!verified || verified.executable !== fingerprint.executable || verified.digest !== fingerprint.digest) {
        throw new Error('Windows provider executable changed during approval')
      }
      await this.store.save(provider, Object.freeze({ ...verified, approvalId: randomUUID() }), eligible)
      return this.list(current)
    } finally {
      this.picking.delete(provider)
    }
  }

  private async list(current: () => boolean): Promise<WindowsDirectTrustStatus[]> {
    const statuses = await Promise.all(WINDOWS_DIRECT_PROVIDERS.map(async provider => ({
      provider,
      executable: (await this.store.read(provider))?.executable,
    })))
    if (!current()) throw new Error('Windows provider approval expired')
    return statuses
  }
}
