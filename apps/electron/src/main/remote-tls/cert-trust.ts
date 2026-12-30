/**
 * Trust decisions for the TLS certificate of a remote server the thin client connects to.
 *
 * Certificate verification is never switched off. A connection is accepted when either
 *
 *  1. Node's normal verification passed (chain to a trusted root, and the host name matches), or
 *  2. the leaf certificate's SHA-256 fingerprint equals a pin the user confirmed earlier.
 *
 * Anything else is refused. An unpinned, untrusted certificate is refused until the user has
 * confirmed its fingerprint in a dialog (trust on first use). A pinned endpoint that now presents
 * a different untrusted certificate is refused with a "certificate changed" error, and the user
 * can only re-trust it by confirming the new fingerprint in a stronger dialog.
 *
 * Pins are keyed by `host:port` because a certificate belongs to an endpoint, and one endpoint is
 * reached by the thin client (`CRAFT_SERVER_URL`), by saved remote workspaces and by the
 * "test connection" step when a workspace is added.
 *
 * The pin file is plain JSON (`remote-server-pins.json` in the config directory). To make the app
 * forget a server, delete its entry. A certificate the user declined in a background reconnect is
 * asked about again after a restart (or at once if they add the workspace or test the connection).
 *
 * This module has no Electron dependency. The dialog and the proxy lookup are injected.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// ─── Fingerprints and endpoint keys ────────────────────────────────────────

/**
 * Normalise a SHA-256 fingerprint to upper-case hex pairs joined by ':' (what Node and OpenSSL
 * print). Accepts the same bytes with or without separators and in any case. Returns null for
 * anything that is not 32 bytes of hex.
 */
export function normalizeFingerprint(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const hex = value.replace(/[:\s-]/g, '')
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null
  return hex.toUpperCase().match(/.{2}/g)!.join(':')
}

/** Electron's `Certificate.fingerprint` is `sha256/<base64 of the digest>`. Returns the normalised hex form, or null. */
export function electronFingerprint(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('sha256/')) return null
  const bytes = Buffer.from(value.slice('sha256/'.length), 'base64')
  return bytes.length === 32 ? normalizeFingerprint(bytes.toString('hex')) : null
}

/**
 * Certificate fields are chosen by whoever runs the server and are shown in a dialog the user bases
 * a trust decision on, so they must not be able to add lines or reorder or hide text. Turns line
 * breaks and other control characters into spaces; removes every format character (`\p{Cf}`:
 * bidirectional controls, zero-width characters, U+2060, tag characters); keeps at most two
 * combining marks in a row; collapses whitespace; and caps the length in characters.
 */
export const MAX_CERT_TEXT_LENGTH = 100
export function sanitizeCertText(value: string, max = MAX_CERT_TEXT_LENGTH): string {
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(cleaned)
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : cleaned
}

/** `host:port` for a ws/wss/http/https URL, lower-cased, with the scheme's default port filled in. */
export function endpointKey(url: string): string {
  const parsed = new URL(url)
  const secure = parsed.protocol === 'wss:' || parsed.protocol === 'https:'
  const port = parsed.port || (secure ? '443' : '80')
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

// ─── Errors ────────────────────────────────────────────────────────────────

export type ServerCertificateErrorCode = 'CERT_UNTRUSTED' | 'CERT_CHANGED'

/** What the TLS layer learned about the server's leaf certificate. */
export interface PeerCertificateInfo {
  /** Node's verdict: chain to a trusted root and host name match. */
  authorized: boolean
  authorizationError?: string
  fingerprint256?: string
  subject?: string
  issuer?: string
  validFrom?: string
  validTo?: string
}

/** The server certificate was refused. The message is written for the user. */
export class ServerCertificateError extends Error {
  readonly code: ServerCertificateErrorCode
  readonly endpoint: string
  readonly fingerprint256: string | null
  /** The pin that was on file, for CERT_CHANGED. */
  readonly pinnedFingerprint256?: string
  readonly cert: PeerCertificateInfo

  constructor(code: ServerCertificateErrorCode, endpoint: string, cert: PeerCertificateInfo, pinned?: string) {
    const fp = normalizeFingerprint(cert.fingerprint256)
    const message = code === 'CERT_CHANGED'
      ? `The TLS certificate of ${endpoint} has changed since you trusted it, so the connection was refused. ` +
        `Trusted SHA-256 fingerprint: ${pinned}. Presented now: ${fp ?? 'unknown'}. ` +
        `If you expect this (for example the server certificate was renewed), confirm the new certificate in the dialog Muskeg Hub shows. ` +
        `Otherwise someone may be intercepting the connection.`
      : `The TLS certificate of ${endpoint} is not trusted (${cert.authorizationError ?? 'unverified certificate'}), so the connection was refused. ` +
        `Its SHA-256 fingerprint is ${fp ?? 'unknown'}. ` +
        `If this is your own server, check that this fingerprint matches the server's certificate, then trust it in the dialog Muskeg Hub shows.`
    super(message)
    this.name = 'ServerCertificateError'
    this.code = code
    this.endpoint = endpoint
    this.fingerprint256 = fp
    this.pinnedFingerprint256 = pinned
    this.cert = cert
  }
}

// ─── Pin store ─────────────────────────────────────────────────────────────

export interface PinRecord {
  /** Normalised SHA-256 fingerprint of the leaf certificate. */
  fingerprint256: string
  /** ISO timestamp of the user's confirmation. */
  trustedAt: string
  /** Certificate subject at the time, for display only. */
  subject?: string
}

export interface PinStore {
  get(endpoint: string): PinRecord | undefined
  set(endpoint: string, record: PinRecord): void
  delete(endpoint: string): void
}

export class MemoryPinStore implements PinStore {
  private readonly pins = new Map<string, PinRecord>()
  get(endpoint: string) { return this.pins.get(endpoint) }
  set(endpoint: string, record: PinRecord) { this.pins.set(endpoint, record) }
  delete(endpoint: string) { this.pins.delete(endpoint) }
}

interface PinFile {
  version: 1
  pins: Record<string, PinRecord>
}

/**
 * Pins in a JSON file in the app's config directory, next to the config that holds the remote
 * workspaces. It holds public information only (fingerprints), but whoever can write it can trust
 * their own certificate, so it is written 0600 and replaced atomically.
 *
 * An unreadable or malformed file is treated as "no pins": every endpoint then needs normal
 * verification or a fresh confirmation, so a corrupt file fails closed.
 */
export class FilePinStore implements PinStore {
  constructor(private readonly path: string) {}

  private read(): PinFile {
    try {
      if (!existsSync(this.path)) return { version: 1, pins: {} }
      const raw = JSON.parse(readFileSync(this.path, 'utf-8')) as Partial<PinFile>
      const pins: Record<string, PinRecord> = {}
      if (raw && typeof raw === 'object' && raw.pins && typeof raw.pins === 'object') {
        for (const [endpoint, rec] of Object.entries(raw.pins)) {
          const fingerprint256 = normalizeFingerprint((rec as PinRecord | undefined)?.fingerprint256)
          if (!fingerprint256) continue
          pins[endpoint] = {
            fingerprint256,
            trustedAt: typeof rec.trustedAt === 'string' ? rec.trustedAt : '',
            ...(typeof rec.subject === 'string' ? { subject: rec.subject } : {}),
          }
        }
      }
      return { version: 1, pins }
    } catch {
      return { version: 1, pins: {} }
    }
  }

  private write(file: PinFile): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 })
    try { chmodSync(tmp, 0o600) } catch { /* not supported on this platform */ }
    renameSync(tmp, this.path)
  }

  get(endpoint: string): PinRecord | undefined {
    const pins = this.read().pins
    return Object.prototype.hasOwnProperty.call(pins, endpoint) ? pins[endpoint] : undefined
  }

  set(endpoint: string, record: PinRecord): void {
    const file = this.read()
    file.pins[endpoint] = record
    this.write(file)
  }

  delete(endpoint: string): void {
    const file = this.read()
    if (!Object.prototype.hasOwnProperty.call(file.pins, endpoint)) return
    delete file.pins[endpoint]
    this.write(file)
  }
}

// ─── Trust decisions ───────────────────────────────────────────────────────

export interface TrustPromptRequest {
  endpoint: string
  /** True when a different certificate is pinned for this endpoint. */
  changed: boolean
  fingerprint256: string
  previousFingerprint256?: string
  authorizationError?: string
  subject?: string
  issuer?: string
  validFrom?: string
  validTo?: string
}

export interface TrustPrompter {
  /** Show the fingerprint and resolve true only if the user explicitly trusts it. */
  confirm(request: TrustPromptRequest): Promise<boolean>
}

export interface CertificateTrustOptions {
  store: PinStore
  /** Without one (tests, headless), an unpinned certificate is simply refused. */
  prompter?: TrustPrompter
  now?: () => Date
  log?: (message: string) => void
}

export class CertificateTrust {
  private readonly store: PinStore
  private readonly prompter?: TrustPrompter
  private readonly now: () => Date
  private readonly log: (message: string) => void
  /** Last refusal per endpoint, so a caller that only sees a failed connection can find out why. */
  private readonly rejections = new Map<string, ServerCertificateError>()
  private readonly inFlight = new Map<string, Promise<boolean>>()
  /** Endpoints a background reconnect has already asked about in this run. */
  private readonly backgroundAsked = new Set<string>()
  private readonly trustedListeners = new Set<(endpoint: string) => void>()
  private readonly pinRevisions = new Map<string, number>()
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: CertificateTrustOptions) {
    this.store = options.store
    this.prompter = options.prompter
    this.now = options.now ?? (() => new Date())
    this.log = options.log ?? (() => {})
  }

  /**
   * Decide whether to continue with this endpoint's certificate. Returns normally to accept and
   * throws a `ServerCertificateError` to refuse. A refusal is remembered for `takeRejection`.
   */
  check(endpoint: string, cert: PeerCertificateInfo): void {
    if (cert.authorized) {
      this.rejections.delete(endpoint)
      // A certificate that verifies normally wins over a pin (a server may move to a real
      // certificate), but a pinned server that does so is worth a line in the log.
      const pin = this.store.get(endpoint)
      const seen = normalizeFingerprint(cert.fingerprint256)
      if (pin && seen && pin.fingerprint256 !== seen) {
        this.log(`${endpoint} presents a normally valid certificate (${seen}) that differs from the pinned one (${pin.fingerprint256}); accepting it`)
      }
      return
    }
    const fingerprint = normalizeFingerprint(cert.fingerprint256)
    const pin = this.store.get(endpoint)
    if (fingerprint && pin && pin.fingerprint256 === fingerprint) {
      this.rejections.delete(endpoint)
      return
    }
    const error = new ServerCertificateError(pin ? 'CERT_CHANGED' : 'CERT_UNTRUSTED', endpoint, cert, pin?.fingerprint256)
    this.rejections.set(endpoint, error)
    throw error
  }

  /** True when `fingerprint` is the pin the user confirmed for this endpoint. */
  isPinned(endpoint: string, fingerprint: string | null): boolean {
    return fingerprint !== null && this.store.get(endpoint)?.fingerprint256 === fingerprint
  }

  /** Snapshot the current explicit trust decision for connection-bound permissions. */
  pinFingerprint(endpoint: string): string | null {
    return this.store.get(endpoint)?.fingerprint256 ?? null
  }

  pinRevision(endpoint: string): number { return this.pinRevisions.get(endpoint) ?? 0 }

  /** The most recent refusal for this endpoint, cleared by the call. */
  takeRejection(endpoint: string): ServerCertificateError | undefined {
    const rejection = this.rejections.get(endpoint)
    this.rejections.delete(endpoint)
    return rejection
  }

  /** Called when a pin is stored, so connections that were refused can retry at once. */
  onTrusted(listener: (endpoint: string) => void): () => void {
    this.trustedListeners.add(listener)
    return () => { this.trustedListeners.delete(listener) }
  }

  /** Remove the pin for an endpoint (the next connection needs normal verification or a new confirmation). */
  forget(endpoint: string): void {
    this.store.delete(endpoint)
    this.pinRevisions.set(endpoint, this.pinRevision(endpoint) + 1)
  }

  /**
   * Ask the user to trust the certificate behind a refusal. Prompts are shown one at a time, and
   * concurrent requests for the same certificate share one dialog.
   *
   * `explicit` is a user action (adding a workspace, testing a connection): it always asks. A
   * background request (a client reconnecting) asks at most once per endpoint per app run,
   * whatever certificate it was refused for, so a server that presents a new certificate on every
   * attempt cannot raise a dialog on every reconnect. After a background decline the endpoint stays
   * refused until the app restarts or the user acts explicitly.
   */
  requestTrust(error: ServerCertificateError, options: { explicit: boolean }): Promise<boolean> {
    const { fingerprint256: fingerprint, endpoint } = error
    if (!this.prompter || !fingerprint) return Promise.resolve(false)
    const key = `${endpoint}|${fingerprint}`
    const existing = this.inFlight.get(key)
    if (existing) return existing
    if (!options.explicit) {
      if (this.backgroundAsked.has(endpoint)) return Promise.resolve(false)
      this.backgroundAsked.add(endpoint)
    }

    const run = this.queue.then(async () => {
      // What other prompts did while this one waited: the pin may have changed since the refusal.
      const pin = this.store.get(endpoint)
      if (pin?.fingerprint256 === fingerprint) return true
      let trusted = false
      try {
        trusted = await this.prompter!.confirm({
          endpoint,
          changed: pin !== undefined,
          fingerprint256: fingerprint,
          previousFingerprint256: pin?.fingerprint256,
          authorizationError: error.cert.authorizationError,
          subject: error.cert.subject,
          issuer: error.cert.issuer,
          validFrom: error.cert.validFrom,
          validTo: error.cert.validTo,
        })
      } catch (err) {
        this.log(`certificate prompt failed: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (trusted) {
        this.store.set(endpoint, {
          fingerprint256: fingerprint,
          trustedAt: this.now().toISOString(),
          ...(error.cert.subject ? { subject: error.cert.subject } : {}),
        })
        this.pinRevisions.set(endpoint, this.pinRevision(endpoint) + 1)
        this.rejections.delete(endpoint)
        for (const listener of this.trustedListeners) {
          try { listener(endpoint) } catch { /* a listener must not break the others */ }
        }
      }
      return trusted
    }).finally(() => { this.inFlight.delete(key) })
    this.queue = run.catch(() => {})
    this.inFlight.set(key, run)
    return run
  }
}

// ─── Requests Chromium itself makes to the configured server ───────────────

function normalizeOriginForCert(urlStr: string): string {
  const u = new URL(urlStr)
  // Electron's certificate-error always reports https://, so compare wss:// and ws:// as that too.
  if (u.protocol === 'wss:') u.protocol = 'https:'
  else if (u.protocol === 'ws:') u.protocol = 'http:'
  return u.origin
}

/**
 * Decision for Electron's `certificate-error` event: accept the certificate only if the request is
 * to the exact origin (scheme, host and port) of the configured server and the certificate is the
 * one the user pinned for that host and port. Everything else, including an unparsable URL, is
 * refused.
 */
export function acceptsChromiumCertificate(
  configuredServerUrl: string,
  requestUrl: string,
  certificateFingerprint: string | null,
  trust: Pick<CertificateTrust, 'isPinned'>,
): boolean {
  try {
    if (normalizeOriginForCert(requestUrl) !== normalizeOriginForCert(configuredServerUrl)) return false
    return trust.isPinned(endpointKey(requestUrl), certificateFingerprint)
  } catch {
    return false
  }
}
