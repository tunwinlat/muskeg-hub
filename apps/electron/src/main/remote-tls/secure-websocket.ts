/**
 * The WebSocket a window's thin client (or a remote workspace) uses to reach a remote server from
 * the Electron main process: through the system proxy, with the server certificate checked by
 * `CertificateTrust`.
 *
 * How the certificate check works. `ws` is told `rejectUnauthorized: false` so that Node completes
 * the handshake and records its own verdict (`socket.authorized`, which covers the chain and the
 * host name) instead of destroying the socket. Verification is not skipped: `verifyPeer` reads that
 * verdict and refuses the connection unless it is positive or the leaf fingerprint is pinned. The
 * check runs as soon as the TLS handshake finishes, before the server's upgrade answer is
 * processed, and again just before `ws` would open the socket. The token is only sent after
 * `open`, so it never reaches a server whose certificate was refused. Both checks fail closed: a
 * `wss:` socket that is not an established TLS socket is refused too.
 */

import type * as http from 'node:http'
import { checkServerIdentity, type PeerCertificate, type TLSSocket } from 'node:tls'
import { WebSocket as NodeWebSocket } from 'ws'
import {
  endpointKey,
  sanitizeCertText,
  type CertificateTrust,
  type PeerCertificateInfo,
  ServerCertificateError,
} from './cert-trust'
import { ResolvingProxyAgent, type ProxyResolver } from './proxy'

export interface RemoteWebSocketDeps {
  trust: CertificateTrust
  resolveProxy: ProxyResolver
  log?: (message: string) => void
  /** Extra trust anchors for Node's own verification (tests use it for a private CA). Not wired to any user setting. */
  ca?: string | Buffer | Array<string | Buffer>
  onVerifiedPeer?: (fingerprint: string | undefined) => void
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || host === '127.0.0.1' || /^127\.\d+\.\d+\.\d+$/.test(host)
}

function describePeer(socket: TLSSocket): PeerCertificateInfo {
  const cert = socket.getPeerCertificate(false)
  const name = (entry: unknown): string | undefined => {
    if (!entry || typeof entry !== 'object') return undefined
    const record = entry as Record<string, unknown>
    const text = record.CN ?? record.O
    return typeof text === 'string' ? sanitizeCertText(text) : undefined
  }
  const clean = (value: unknown): string | undefined => typeof value === 'string' ? sanitizeCertText(value) : undefined
  const error = socket.authorizationError
  return {
    authorized: socket.authorized === true,
    authorizationError: error ? sanitizeCertText(typeof error === 'string' ? error : (error as Error).message) : undefined,
    fingerprint256: cert && typeof cert.fingerprint256 === 'string' ? cert.fingerprint256 : undefined,
    subject: name(cert?.subject),
    issuer: name(cert?.issuer),
    validFrom: clean(cert?.valid_from),
    validTo: clean(cert?.valid_to),
  }
}

/** Create the `ws` socket. `wss:` URLs get the certificate check. `ws:` URLs are connected as given. */
export function createRemoteWebSocket(url: string, deps: RemoteWebSocketDeps): WebSocket {
  const parsed = new URL(url)
  const secure = parsed.protocol === 'wss:'
  const endpoint = endpointKey(url)
  const log = deps.log ?? (() => {})

  const options: import('ws').ClientOptions = {}
  // Loopback is never proxied (Chromium's resolver also answers DIRECT for it).
  if (!isLoopbackHost(parsed.hostname)) {
    options.agent = new ResolvingProxyAgent(url, deps.resolveProxy, log) as unknown as http.Agent
  }

  if (secure) {
    // Node still verifies; see the file comment. Anything that is not accepted below is refused.
    options.rejectUnauthorized = false
    // Check the certificate against the server we mean to reach. Without this, the proxy agents
    // pass no `host` or `servername` for an IP target, and Node would check the certificate against
    // the *proxy's* host name: a certificate valid for the proxy would count as valid for the server.
    const targetHost = parsed.hostname.replace(/^\[|\]$/g, '')
    // ws types this callback differently from Node's (boolean vs Error | undefined); Node's contract applies.
    options.checkServerIdentity = ((_host: string, cert: PeerCertificate) =>
      checkServerIdentity(targetHost, cert)) as unknown as import('ws').ClientOptions['checkServerIdentity']
    if (deps.ca) options.ca = deps.ca
    options.finishRequest = (req, websocket) => {
      let checked = false
      let failed = false

      const refuse = (error: Error, socket?: TLSSocket) => {
        if (failed) return
        failed = true
        if (error instanceof ServerCertificateError) {
          // Ask in the background so a pinned/unpinned fix reconnects on its own.
          void deps.trust.requestTrust(error, { explicit: false })
        }
        // ws listens for this on the request: it closes and reports the error synchronously.
        req.emit('error', error)
        socket?.destroy()
        req.destroy()
      }

      const verify = (socket: unknown): boolean => {
        if (checked) return true
        const tlsSocket = socket as TLSSocket
        if (!tlsSocket || typeof tlsSocket.getPeerCertificate !== 'function' || tlsSocket.encrypted !== true) {
          refuse(new Error(`Refusing to use ${endpoint}: the connection is not TLS-protected.`), tlsSocket)
          return false
        }
        try {
          const peer = describePeer(tlsSocket)
          deps.trust.check(endpoint, peer)
          deps.onVerifiedPeer?.(peer.fingerprint256)
          checked = true
          return true
        } catch (err) {
          refuse(err instanceof Error ? err : new Error(String(err)), tlsSocket)
          return false
        }
      }

      req.on('socket', (socket) => {
        const tlsSocket = socket as TLSSocket
        // If the handshake already finished, the check below at upgrade time covers it.
        if (typeof tlsSocket.once === 'function') tlsSocket.once('secureConnect', () => { verify(tlsSocket) })
      })
      // Before ws's own `upgrade` listener, which would open the socket.
      req.prependListener('upgrade', (_res: http.IncomingMessage, socket: unknown) => { verify(socket) })
      req.end()
    }
  }

  return new NodeWebSocket(url, options) as unknown as WebSocket
}
