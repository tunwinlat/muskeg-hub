/** Main-owned link approvals. The agent's preferences RPC never reads or writes this file. */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

export interface LinkGrant { serverKey: string; serverLabel: string | null; scheme: string }
function schemeName(s: unknown): string | undefined {
  if (typeof s !== 'string') return undefined
  const value = s.trim().toLowerCase().replace(/:$/, '')
  return /^[a-z][a-z0-9+.-]{0,63}$/.test(value) ? value : undefined
}
function validIdentity(key: unknown, label: unknown): boolean {
  return key === 'local' ? label === null : typeof key === 'string' && /^remote:[a-f0-9]{64}$/.test(key) &&
    typeof label === 'string' && label.length > 0 && label.length <= 255 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)
}
/** One store per Electron userData profile, protected by its single-instance lock. */
export class LinkGrantStore {
  private readonly file: string
  private revisionNumber = 0
  constructor(private readonly profileDir: string) {
    this.file = join(profileDir, 'link-scheme-grants.json')
  }
  revision(): number { return this.revisionNumber }
  list(): LinkGrant[] {
    try {
      if (!existsSync(this.file)) return []
      const stored: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!Array.isArray(stored)) return []
      const result: LinkGrant[] = []
      for (const item of stored) {
        if (!item || typeof item !== 'object') continue
        const { serverKey, serverLabel, scheme } = item as LinkGrant
        const normalized = schemeName(scheme)
        if (!normalized || !validIdentity(serverKey, serverLabel)) continue
        if (!result.some(g => g.serverKey === serverKey && g.scheme === normalized)) result.push({ serverKey, serverLabel, scheme: normalized })
        if (result.length === 100) break
      }
      return result
    } catch { return [] }
  }
  private save(grants: LinkGrant[]): void {
    mkdirSync(this.profileDir, { recursive: true })
    const temp = `${this.file}.${randomUUID()}.tmp`
    let created = false
    let fd: number | undefined
    try {
      fd = openSync(temp, 'wx', 0o600)
      created = true
      writeFileSync(fd, JSON.stringify(grants, null, 2))
      closeSync(fd)
      fd = undefined
      renameSync(temp, this.file)
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd) } catch { /* best effort */ } }
      if (created) { try { unlinkSync(temp) } catch { /* best effort */ } }
      throw error
    }
  }
  add(grant: LinkGrant): boolean {
    const scheme = schemeName(grant.scheme)
    if (!scheme || !validIdentity(grant.serverKey, grant.serverLabel)) return false
    const grants = this.list()
    if (grants.some(g => g.serverKey === grant.serverKey && g.scheme === scheme)) return true
    if (grants.length >= 100) return false
    this.save([...grants, { ...grant, scheme }])
    return true
  }
  revoke(serverKey: string, scheme: string): LinkGrant[] {
    const normalized = schemeName(scheme)
    if (typeof serverKey !== 'string' || !normalized) throw new Error('Invalid link grant')
    this.revisionNumber++
    const grants = this.list()
    const remaining = grants.filter(g => g.serverKey !== serverKey || g.scheme !== normalized)
    if (remaining.length !== grants.length) this.save(remaining)
    return remaining
  }
  clear(): LinkGrant[] {
    this.revisionNumber++
    this.save([])
    return []
  }
}
