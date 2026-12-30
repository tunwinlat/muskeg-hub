/**
 * The app-wide remote TLS service (pin store, proxy lookup, confirmation dialog), installed once
 * from the main process entry. Kept apart from the Electron wiring so code that only needs to ask
 * for a socket doesn't import Electron.
 */

import type { CertificateTrust } from './cert-trust'

export interface RemoteTls {
  trust: CertificateTrust
  /** A socket for a remote server URL: system proxy, certificate pin check. */
  createWebSocket(url: string, onVerifiedPeer?: (fingerprint: string | undefined) => void): WebSocket
}

let installed: RemoteTls | null = null

export function setRemoteTls(service: RemoteTls | null): void {
  installed = service
}

/** Null when not installed (tests, tools). Callers then fall back to a plain, fully verified socket. */
export function getRemoteTls(): RemoteTls | null {
  return installed
}
