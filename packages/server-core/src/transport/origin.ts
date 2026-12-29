/**
 * Origin policy for cookie-authenticated WebSocket upgrades.
 *
 * A browser attaches the Web UI session cookie to every WebSocket it opens to the server's host,
 * whichever page opened it. SameSite does not stop that from sibling subdomains or other ports on
 * the same host (cookies ignore ports), so a connection authenticated *only* by that cookie must
 * also come from the Web UI's own origin (or an explicitly allowed one). Bearer-token clients are
 * not subject to this: a page cannot read the token.
 *
 * The browser-facing host is `X-Forwarded-Host` (first value), else RFC 7239 `Forwarded: host=`,
 * else `Host` — the same order the Web UI HTTP handler uses to build its URLs. A web page cannot
 * set these headers on a WebSocket upgrade, so trusting them here does not help a cross-site
 * attacker; a non-browser client could forge them, but it would also need the cookie.
 */

import type { IncomingMessage } from 'node:http'
import { getForwardedParam } from './forwarded'

/** The parts of the HTTP upgrade request the handshake needs after the socket is accepted. */
export interface UpgradeRequestInfo {
  cookie: string | null
  origin: string | null
  host: string | null
  /** First value of X-Forwarded-Host. */
  forwardedHost: string | null
  /** First value of X-Forwarded-Proto. */
  forwardedProto: string | null
  /** Raw RFC 7239 Forwarded header. */
  forwarded: string | null
  /** Whether the upgrade arrived over TLS on this server's own socket. */
  encrypted: boolean
  loopbackPeer?: boolean
}

function firstHeaderValue(value: string | string[] | undefined): string | null {
  const raw = Array.isArray(value) ? value[0] : value
  const first = raw?.split(',')[0]?.trim()
  return first || null
}

export function extractUpgradeRequestInfo(req: IncomingMessage): UpgradeRequestInfo {
  const forwarded = req.headers.forwarded
  return {
    cookie: req.headers.cookie ?? null,
    origin: typeof req.headers.origin === 'string' ? req.headers.origin : null,
    host: req.headers.host ?? null,
    forwardedHost: firstHeaderValue(req.headers['x-forwarded-host']),
    forwardedProto: firstHeaderValue(req.headers['x-forwarded-proto']),
    forwarded: Array.isArray(forwarded) ? forwarded.join(',') : forwarded ?? null,
    encrypted: !!(req.socket as { encrypted?: boolean } | undefined)?.encrypted,
    loopbackPeer: ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket?.remoteAddress ?? ''),
  }
}

/**
 * Normalise a browser origin to `scheme://host[:port]` (lowercase, default port dropped).
 * Returns null for a missing, opaque (`null`) or non-http(s) origin.
 */
export function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed || trimmed === 'null') return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    // An origin has no path, query or credentials; reject anything that is really a URL.
    if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
      return null
    }
    return `${url.protocol}//${url.host}`
  } catch {
    return null
  }
}

/**
 * Parse a comma-separated origin allowlist (e.g. `CRAFT_WEBUI_ALLOWED_ORIGINS`).
 * Throws on an entry that is not an `http(s)://host[:port]` origin so a typo fails loudly at startup.
 */
export function parseAllowedOrigins(value: string | null | undefined): string[] {
  if (!value) return []
  const origins: string[] = []
  for (const entry of value.split(',')) {
    const trimmed = entry.trim()
    if (!trimmed) continue
    // Wildcards are not supported; reject them rather than accept an entry that never matches.
    if (trimmed.includes('*')) {
      throw new Error(`"${trimmed}" contains a wildcard; list each origin explicitly`)
    }
    const normalized = normalizeOrigin(trimmed.replace(/\/$/, ''))
    if (!normalized) {
      throw new Error(`"${trimmed}" is not an origin (expected http(s)://host[:port])`)
    }
    if (!origins.includes(normalized)) origins.push(normalized)
  }
  return origins
}

/** The scheme the browser used, when it can be known; null when it cannot. */
function browserFacingScheme(info: UpgradeRequestInfo): 'http:' | 'https:' | null {
  const proto = (info.forwardedProto || getForwardedParam(info.forwarded, 'proto'))?.toLowerCase()
  if (proto === 'https' || proto === 'wss') return 'https:'
  if (proto === 'http' || proto === 'ws') return 'http:'
  if (proto) return null
  // Without proxy headers only a TLS socket tells us the scheme: a plaintext socket may sit
  // behind a TLS-terminating proxy that does not send X-Forwarded-Proto.
  return info.encrypted ? 'https:' : null
}

export function browserFacingHost(info: UpgradeRequestInfo): string | null {
  return info.forwardedHost || getForwardedParam(info.forwarded, 'host') || info.host || null
}

export type OriginCheckResult =
  | { allowed: true; reason: 'same-origin' | 'allowlisted' }
  | { allowed: false; reason: 'missing-origin' | 'origin-mismatch'; expectedHost: string | null }

/**
 * Decide whether a cookie-authenticated upgrade may proceed.
 *
 * Allowed when the Origin is in `allowedOrigins` (normalised), or when its host[:port] equals the
 * browser-facing host (case-insensitive, default ports ignored) and, when the browser-facing scheme
 * is known, its scheme matches too.
 */
export function checkUpgradeOrigin(info: UpgradeRequestInfo, allowedOrigins: readonly string[]): OriginCheckResult {
  const origin = normalizeOrigin(info.origin)
  const expectedHost = browserFacingHost(info)
  if (!origin) return { allowed: false, reason: 'missing-origin', expectedHost }

  if (allowedOrigins.includes(origin)) return { allowed: true, reason: 'allowlisted' }
  if (!expectedHost) return { allowed: false, reason: 'origin-mismatch', expectedHost }

  const originUrl = new URL(origin)
  const scheme = browserFacingScheme(info)
  if (scheme && originUrl.protocol !== scheme) {
    return { allowed: false, reason: 'origin-mismatch', expectedHost }
  }

  let normalizedHost: string
  try {
    // Parse with the origin's scheme so an explicit default port (`host:443`) compares equal.
    normalizedHost = new URL(`${originUrl.protocol}//${expectedHost}`).host
  } catch {
    return { allowed: false, reason: 'origin-mismatch', expectedHost }
  }
  if (normalizedHost === originUrl.host) return { allowed: true, reason: 'same-origin' }
  return { allowed: false, reason: 'origin-mismatch', expectedHost }
}
