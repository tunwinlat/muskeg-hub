/**
 * Runs one scenario for secure-websocket.test.ts under real Node (the Electron main process
 * runtime). Under Bun, `ws` is Bun's own implementation and ignores the `agent` and
 * `finishRequest` options the production code relies on, so the test bundles this file with
 * esbuild and runs it with `node`.
 *
 * Input: one JSON argument (see `Scenario`). Output: one JSON line on stdout (`Result`).
 */

import { readFileSync } from 'node:fs'
import { createServer as createHttpServer, type IncomingMessage } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Socket } from 'node:net'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { WebSocketServer } from 'ws'
import { CertificateTrust, MemoryPinStore, type TrustPromptRequest } from '../../cert-trust'
import { createRemoteWebSocket } from '../../secure-websocket'
import { WsRpcClient } from '../../../../../../../packages/server-core/src/transport/client'

interface Scenario {
  certDir: string
  /** Certificate the server presents: file stem in certDir. */
  serverCert: 'leaf' | 'selfA' | 'selfB' | 'nameOnly'
  /** Host in the URL. Anything but 127.0.0.1 only works through a proxy (which maps it to loopback). */
  host: '127.0.0.1' | 'server.test' | '10.255.255.1'
  /** Host name the proxy is reached by (the resolver's answer). */
  proxyHost: string
  /** What the proxy does with CONNECT: tunnel, refuse with 403/407, or answer 101 instead of tunnelling. */
  proxyMode: 'tunnel' | 'deny' | 'fake101' | 'auth'
  /** Trust the test CA in Node's own verification. */
  trustCa: boolean
  /** Pin to preload for the endpoint: a cert stem, or none. */
  pin: 'leaf' | 'selfA' | 'selfB' | null
  proxy: 'none' | 'connect' | 'dead-first' | 'socks5' | 'socks4'
  prompt: 'none' | 'trust' | 'decline'
  attempts: number
  rpc?: boolean
}

interface Attempt {
  opened: boolean
  error: string | null
}

const scenario = JSON.parse(process.argv[2]) as Scenario
const pem = (stem: string, ext: 'crt' | 'key') => readFileSync(join(scenario.certDir, `${stem}.${ext}`), 'utf-8')
const fingerprintOf = (stem: string) => new X509Certificate(pem(stem, 'crt')).fingerprint256

function sleep(ms: number) { return new Promise((resolve) => setTimeout(resolve, ms)) }

async function main() {
  // ── Server ────────────────────────────────────────────────────────────
  let serverConnections = 0
  let tokenReceived = false
  const httpsServer = createHttpsServer({ cert: pem(scenario.serverCert, 'crt'), key: pem(scenario.serverCert, 'key') })
  const wss = new WebSocketServer({ server: httpsServer })
  wss.on('connection', (socket) => {
    serverConnections++
    socket.on('message', (data) => { if (data.toString() === 'TOKEN') tokenReceived = true })
  })
  await new Promise<void>((resolve) => httpsServer.listen(0, '127.0.0.1', resolve))
  const serverPort = (httpsServer.address() as AddressInfo).port

  // ── CONNECT proxy (maps server.test to loopback, like a proxy that can resolve it) ─────
  const proxyConnects: string[] = []
  const proxyServer = createHttpServer()
  proxyServer.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    proxyConnects.push(req.url ?? '')
    if (scenario.proxyMode === 'auth') {
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=fixture\r\nContent-Length: 0\r\n\r\n')
      return
    }
    if (scenario.proxyMode === 'deny') {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
      return
    }
    if (scenario.proxyMode === 'fake101') {
      clientSocket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: AAAAAAAAAAAAAAAAAAAAAAAAAAA=\r\n\r\n')
      return
    }
    const [host, port] = (req.url ?? '').split(':')
    if (Number(port) !== serverPort) { clientSocket.destroy(); return }
    const upstream = netConnect(Number(port), host.startsWith('127.') ? host : '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
  const proxyPort = (proxyServer.address() as AddressInfo).port

  // A minimal SOCKS5 server (no authentication, CONNECT only) that, like the HTTP proxy, maps any
  // non-loopback target to loopback.
  const socksServer = createNetServer((client) => {
    client.on('error', () => client.destroy())
    client.once('data', () => {
      client.write(Buffer.from([5, 0])) // version 5, no authentication
      client.once('data', (req: Buffer) => {
        const atyp = req[3]
        const port = req.readUInt16BE(req.length - 2)
        const host = atyp === 1 ? [...req.subarray(4, 8)].join('.') : atyp === 3 ? req.subarray(5, 5 + req[4]).toString() : '::1'
        proxyConnects.push(`${host}:${port}`)
        if (port !== serverPort) { client.destroy(); return }
        const upstream = netConnect(port, host.startsWith('127.') ? host : '127.0.0.1', () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          upstream.pipe(client)
          client.pipe(upstream)
        })
        upstream.on('error', () => client.destroy())
      })
    })
  })
  await new Promise<void>((resolve) => socksServer.listen(0, '127.0.0.1', resolve))
  const socksPort = (socksServer.address() as AddressInfo).port
  const socks4Server = createNetServer((client) => {
    client.on('error', () => client.destroy())
    let req = Buffer.alloc(0)
    const onHandshake = (chunk: Buffer) => {
      req = Buffer.concat([req, chunk])
      if (req.length > 4096) { client.destroy(); return }
      if (req.length < 8) return
      if (req[0] !== 4 || req[1] !== 1) { client.destroy(); return }
      const port = req.readUInt16BE(2)
      const address = [...req.subarray(4, 8)].join('.')
      const userEnd = req.indexOf(0, 8)
      if (userEnd < 0) return
      const isSocks4a = address.startsWith('0.0.0.') && address !== '0.0.0.0'
      const nameEnd = isSocks4a ? req.indexOf(0, userEnd + 1) : userEnd
      if (nameEnd < 0) return
      const host = isSocks4a ? req.subarray(userEnd + 1, nameEnd).toString() : address
      proxyConnects.push(`${host}:${port}`)
      if (port !== serverPort || (host !== 'server.test' && host !== '10.255.255.1')) { client.destroy(); return }
      client.pause()
      client.off('data', onHandshake)
      const remaining = req.subarray(nameEnd + 1)
      const upstream = netConnect(port, '127.0.0.1', () => {
        client.write(Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]))
        upstream.write(remaining)
        upstream.pipe(client); client.pipe(upstream)
        client.resume()
      })
      upstream.on('error', () => client.destroy())
    }
    client.on('data', onHandshake)
  })
  await new Promise<void>((resolve) => socks4Server.listen(0, '127.0.0.1', resolve))
  const socks4Port = (socks4Server.address() as AddressInfo).port
  // A port nothing listens on.
  const deadServer = createHttpServer()
  await new Promise<void>((resolve) => deadServer.listen(0, '127.0.0.1', resolve))
  const deadPort = (deadServer.address() as AddressInfo).port
  await new Promise<void>((resolve) => deadServer.close(() => resolve()))

  const resolveProxy = async (): Promise<string> =>
    scenario.proxy === 'connect' ? `PROXY ${scenario.proxyHost}:${proxyPort}`
      : scenario.proxy === 'socks4' ? `SOCKS4 ${scenario.proxyHost}:${socks4Port}`
      : scenario.proxy === 'socks5' ? `SOCKS5 ${scenario.proxyHost}:${socksPort}`
      : scenario.proxy === 'dead-first' ? `PROXY ${scenario.proxyHost}:${deadPort}; PROXY ${scenario.proxyHost}:${proxyPort}`
        : 'DIRECT'

  // ── Trust ─────────────────────────────────────────────────────────────
  const endpoint = `${scenario.host}:${serverPort}`
  const store = new MemoryPinStore()
  if (scenario.pin) {
    store.set(endpoint, { fingerprint256: fingerprintOf(scenario.pin), trustedAt: '2026-01-01T00:00:00.000Z' })
  }
  const prompts: TrustPromptRequest[] = []
  const trust = new CertificateTrust({
    store,
    prompter: scenario.prompt === 'none' ? undefined : {
      confirm: async (request) => { prompts.push(request); return scenario.prompt === 'trust' },
    },
  })

  // ── Attempts ──────────────────────────────────────────────────────────
  const attempts: Attempt[] = []
  const verifiedPeers: Array<string | undefined> = []
  for (let i = 0; i < scenario.attempts; i++) {
    const url = `wss://${scenario.host}:${serverPort}/`
    const ws = createRemoteWebSocket(url, {
      trust,
      resolveProxy,
      onVerifiedPeer: (fingerprint) => verifiedPeers.push(fingerprint),
      ca: scenario.trustCa ? pem('ca', 'crt') : undefined,
    })
    const attempt = await new Promise<Attempt>((resolve) => {
      const timer = setTimeout(() => resolve({ opened: false, error: 'harness timeout' }), 8000)
      let error: string | null = null
      ws.onopen = () => {
        // What the real client does on open: send the token.
        ws.send('TOKEN')
        clearTimeout(timer)
        setTimeout(() => { ws.close(); resolve({ opened: true, error: null }) }, 150)
      }
      ws.onerror = (event: Event) => {
        const e = event as unknown as { message?: string; error?: Error }
        error = e.message ?? e.error?.message ?? 'error'
      }
      ws.onclose = () => {
        clearTimeout(timer)
        resolve({ opened: false, error })
      }
    })
    attempts.push(attempt)
    if (attempt.opened) break
    // Let a background prompt (and the pin it stores) finish before "reconnecting".
    await sleep(300)
  }
  await sleep(100)

  let rpcError: string | null = null
  if (scenario.rpc) {
    const url = `wss://${scenario.host}:${serverPort}/`
    const client = new WsRpcClient(url, {
      token: 'TOKEN', autoReconnect: false,
      webSocketFactory: (target) => createRemoteWebSocket(target, { trust, resolveProxy }),
    })
    client.connect()
    const deadline = Date.now() + 5000
    while (!client.getConnectionState().lastError && Date.now() < deadline) await sleep(20)
    rpcError = client.getConnectionState().lastError?.message ?? null
    client.destroy()
  }

  const pin = store.get(endpoint)
  const result = {
    attempts,
    rpcError,
    serverConnections,
    tokenReceived,
    proxyConnects,
    prompts,
    verifiedPeers,
    pin: pin?.fingerprint256 ?? null,
    expected: {
      leaf: fingerprintOf('leaf'),
      selfA: fingerprintOf('selfA'),
      selfB: fingerprintOf('selfB'),
    },
  }
  process.stdout.write(JSON.stringify(result) + '\n')
  httpsServer.close()
  proxyServer.close()
  socksServer.close()
  socks4Server.close()
  process.exit(0)
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ harnessError: err instanceof Error ? err.stack : String(err) }) + '\n')
  process.exit(1)
})
