import { createPrivateKey, X509Certificate } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { createSecureContext } from 'node:tls'
import type { ServerConfig } from '@craft-agent/shared/config/server-config'

type TlsPaths = Pick<ServerConfig, 'tlsCertPath' | 'tlsKeyPath'>
type TlsPair = { cert: Buffer; key: Buffer }

// Settings input can name arbitrary paths. Limit reads to regular PEM files with room for a chain.
const MAX_TLS_FILE_BYTES = 1024 * 1024

function readTlsFile(path: string, label: string): Buffer {
  try {
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || !info.size || info.size > MAX_TLS_FILE_BYTES) throw new Error('Invalid TLS file')
      const bytes = Buffer.alloc(info.size + 1)
      let size = 0
      while (size < bytes.length) {
        const read = readSync(fd, bytes, size, bytes.length - size, null)
        if (!read) break
        size += read
      }
      if (size !== info.size) throw new Error('TLS file size changed while reading')
      return bytes.subarray(0, size)
    } finally {
      closeSync(fd)
    }
  } catch {
    throw new Error(`Could not read the TLS ${label} file`)
  }
}

/** Construct the same kind of TLS context used by the HTTPS listener, without binding a port. */
export function loadEmbeddedServerTls(config?: TlsPaths): TlsPair | undefined {
  const { tlsCertPath, tlsKeyPath } = config ?? {}
  if (!tlsCertPath && !tlsKeyPath) return undefined
  if (!tlsCertPath || !tlsKeyPath) throw new Error('TLS requires a certificate and private key')
  const pair = { cert: readTlsFile(tlsCertPath, 'certificate'), key: readTlsFile(tlsKeyPath, 'private key') }
  try {
    // The certificate parser reads the leaf first. Keep the complete PEM chain for the
    // listener, and check the pair explicitly on runtimes with lazy TLS contexts.
    const leaf = new X509Certificate(pair.cert)
    if (!leaf.checkPrivateKey(createPrivateKey(pair.key))) throw new Error('TLS key does not match the certificate')
    createSecureContext(pair)
  } catch {
    throw new Error('TLS certificate and private key could not initialize a secure context')
  }
  return pair
}

export function isEmbeddedServerLoopback(host: string): boolean {
  return host === 'localhost' || host === '::1' || (isIPv4(host) && host.startsWith('127.'))
}

export function resolveEmbeddedServerTls(
  host: string,
  activeTlsConfig?: TlsPaths,
): { host: string; tls?: TlsPair; loopbackTlsFailure?: string } {
  try {
    return { host, tls: loadEmbeddedServerTls(activeTlsConfig) }
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Could not initialize TLS'
    if (!isEmbeddedServerLoopback(host)) {
      throw new Error(`Cannot start the network server with the configured TLS pair. ${reason}`)
    }
    // Keep the private desktop transport available to repair settings. Using a literal
    // address here ensures hostname resolution cannot turn the fallback into a network bind.
    return { host: host === 'localhost' ? '127.0.0.1' : host, loopbackTlsFailure: reason }
  }
}
