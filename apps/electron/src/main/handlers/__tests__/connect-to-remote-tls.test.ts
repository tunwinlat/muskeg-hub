/**
 * connectToRemote (used by "test connection" when a workspace is added, by transfers and by
 * Crafty): a refused server certificate is the one failure the user can fix on the spot, so it asks
 * once and retries once. Declining, or no way to ask, keeps the connection refused.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { CertificateTrust, MemoryPinStore, type PeerCertificateInfo, type TrustPromptRequest } from '../../remote-tls/cert-trust'
import { setRemoteTls } from '../../remote-tls/registry'
import { connectToRemote, registerWorkspaceGuiHandlers } from '../workspace'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'

const FP = 'AA:'.repeat(31) + 'AA'
const URL_ = 'wss://server.example.com:9100'
const ENDPOINT = 'server.example.com:9100'
const SELF_SIGNED: PeerCertificateInfo = { authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT', fingerprint256: FP }

/** A socket that fails to connect straight away, the way ws does when the certificate is refused. */
function failingSocket(message: string): WebSocket {
  const socket: Record<string, unknown> = { readyState: 0, close() {}, send() {} }
  setTimeout(() => {
    const onerror = socket.onerror as ((event: unknown) => void) | undefined
    const onclose = socket.onclose as ((event: unknown) => void) | undefined
    onerror?.({ message })
    onclose?.({ code: 1006, reason: '' })
  }, 0)
  return socket as unknown as WebSocket
}

function install(answer: boolean | 'no-prompter') {
  const asked: TrustPromptRequest[] = []
  const trust = new CertificateTrust({
    store: new MemoryPinStore(),
    prompter: answer === 'no-prompter' ? undefined : { confirm: async (request) => { asked.push(request); return answer } },
  })
  let sockets = 0
  setRemoteTls({
    trust,
    createWebSocket: () => {
      sockets++
      // Mimic the socket layer: the check refuses and records why, unless a pin now exists.
      try {
        trust.check(ENDPOINT, SELF_SIGNED)
      } catch (err) {
        return failingSocket((err as Error).message)
      }
      return failingSocket('connected, but this fake never completes the handshake')
    },
  })
  return { asked, trust, sockets: () => sockets }
}

afterEach(() => setRemoteTls(null))

it('fails closed for discovery and transfer when the TLS factory is unavailable or throws', async () => {
  setRemoteTls(null)
  expect(await connectToRemote('https://server.example.com', 'token', 'workspace')).toEqual({ client: null, error: 'Connection failed' })
  const trust = new CertificateTrust({ store: new MemoryPinStore() })
  setRemoteTls({ trust, createWebSocket: () => { throw new Error('private detail') } })
  expect(await connectToRemote(URL_, 'token', 'workspace')).toEqual({ client: null, error: 'Connection failed' })
})

describe('connectToRemote with a refused certificate', () => {
  it('asks the user, and retries once after they trust it', async () => {
    const { asked, sockets, trust } = install(true)
    const result = await connectToRemote(URL_, 'token')
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ endpoint: ENDPOINT, fingerprint256: FP, changed: false })
    expect(sockets()).toBe(2)
    expect(trust.isPinned(ENDPOINT, FP)).toBe(true)
    // The fake never finishes the handshake, so the retry fails for that reason, not the certificate.
    expect(result.client).toBeNull()
    expect(result.error).not.toContain('is not trusted')
  })

  it('does not retry, and reports the certificate error, when the user declines', async () => {
    const { asked, sockets, trust } = install(false)
    const result = await connectToRemote(URL_, 'token')
    expect(asked).toHaveLength(1)
    expect(sockets()).toBe(1)
    expect(trust.isPinned(ENDPOINT, FP)).toBe(false)
    expect(result.client).toBeNull()
    expect(result.error).toContain('is not trusted')
    expect(result.error).toContain(FP)
  })

  it('reports the certificate error when there is no way to ask', async () => {
    const { sockets } = install('no-prompter')
    const result = await connectToRemote(URL_, 'token')
    expect(sockets()).toBe(1)
    expect(result.client).toBeNull()
    expect(result.error).toContain('is not trusted')
  })
})

it('reports an authentication refusal as the fixed Invalid token result without peer text', async () => {
  const trust = new CertificateTrust({ store: new MemoryPinStore() })
  setRemoteTls({ trust, createWebSocket: () => {
    const socket: Record<string, any> = { OPEN: 1, readyState: 1, close() {}, send() {
      queueMicrotask(() => socket.onmessage?.({ data: JSON.stringify({ type: 'error', id: 'fixture', error: { code: 'AUTH_FAILED', message: 'synthetic-secret from peer' } }) }))
    } }
    setTimeout(() => socket.onopen?.(), 0)
    return socket as unknown as WebSocket
  } })
  const handlers = new Map<string, (...args: any[]) => Promise<any>>()
  registerWorkspaceGuiHandlers({ handle: (channel: string, handler: (...args: any[]) => Promise<any>) => { handlers.set(channel, handler) } } as never, { windowManager: undefined } as never)
  const result = await handlers.get(RPC_CHANNELS.remote.TEST_CONNECTION)!(null, URL_, 'token')
  expect(result).toEqual({ ok: false, error: 'Invalid token' })
  expect(JSON.stringify(result)).not.toContain('synthetic-secret')
})
