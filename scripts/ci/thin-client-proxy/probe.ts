import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createInterface } from 'node:readline'
import { app, session, type ProxyConfig } from 'electron'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { WebSocket, WebSocketServer } from 'ws'
import { installRemoteTls } from '../../../apps/electron/src/main/remote-tls/electron'

const [dir, socksScript] = process.argv.slice(-2)
assert.ok(dir && socksScript, 'Fixture directory and SOCKS launcher are required')
const profile = join(dir, 'profile')
mkdirSync(profile)
app.setPath('userData', profile)

async function listen(server: Server, port = 0): Promise<number> {
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return (server.address() as AddressInfo).port
}

async function sendProbe(socket: WebSocket | globalThis.WebSocket): Promise<void> {
  // Install the error listener before sending any application data.
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('error', event => {
      const message = 'message' in event ? String(event.message) : 'WebSocket failed'
      reject(new Error(message))
    }, { once: true })
    socket.addEventListener('open', () => socket.send('synthetic-token'), { once: true })
    socket.addEventListener('message', event => {
      if (event.data === 'ack') resolve()
      else reject(new Error('Missing WebSocket acknowledgement'))
    }, { once: true })
  }).finally(() => socket.close())
}

function summarizeSystemRoute(result: string): string {
  assert.ok(result.trim(), 'Chromium returned an empty system proxy resolution')
  // The runner's configured route may contain private addresses. Emit only a classification.
  return result.trim() === 'DIRECT' ? 'DIRECT' : 'non-DIRECT'
}

async function main(): Promise<void> {
  await app.whenReady()
  const chromium = session.defaultSession
  const service = installRemoteTls()
  const cert = readFileSync(join(dir, 'server.pem'))
  const target = createHttpsServer({ cert, key: readFileSync(join(dir, 'server.key')) })
  const wss = new WebSocketServer({ server: target })
  let connections = 0
  let tokens = 0
  wss.on('connection', ws => {
    connections++
    ws.on('message', data => {
      if (data.toString() === 'synthetic-token') tokens++
      ws.send('ack')
    })
  })
  const port = await listen(target)
  const url = `wss://server.test:${port}/`
  const setProxy = async (config: ProxyConfig) => {
    await chromium.setProxy(config)
    await chromium.closeAllConnections()
    await chromium.forceReloadProxyConfig()
  }

  console.log(`Electron ${process.versions.electron} / ${process.platform} / ${process.arch}`)
  // Restrict CONNECT to the one synthetic destination and never log header values.
  const credentials = 'fixture-user:fixture-password'
  const expectedAuth = `Basic ${Buffer.from(credentials).toString('base64')}`
  let requiresAuth = false
  const connects: Array<'absent' | 'valid' | 'other'> = []
  const httpProxy = createServer()
  httpProxy.on('connect', (req, client, head) => {
    if (req.url !== `server.test:${port}`) {
      client.destroy()
      return
    }
    const header = req.headers['proxy-authorization']
    const auth = header === undefined ? 'absent' : header === expectedAuth ? 'valid' : 'other'
    connects.push(auth)
    if (requiresAuth && auth !== 'valid') {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const upstream = connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.on('close', () => upstream.destroy())
  })
  const nativePac = process.env.THIN_CLIENT_NATIVE_PAC_URL
  const proxyPort = nativePac ? Number(process.env.THIN_CLIENT_NATIVE_PROXY_PORT) : 0
  const httpAddress = `127.0.0.1:${await listen(httpProxy, proxyPort)}`

  const probe = async (route: string, targetUrl = url) => {
    assert.equal(await chromium.resolveProxy(targetUrl), route)
    const before = tokens
    await sendProbe(service.createWebSocket(targetUrl))
    assert.equal(tokens, before + 1)
  }

  if (nativePac) {
    const expected = `PROXY ${httpAddress}`
    const resolveWithRetries = async (mode: string) => {
      for (const wait of [0, 250, 1_000, 3_000, 5_000]) {
        await delay(wait)
        const route = await chromium.resolveProxy(url)
        console.log(`Chromium ${mode} after ${wait}ms delay: ${route === expected ? 'expected loopback HTTP proxy' : summarizeSystemRoute(route)}`)
        if (route === expected) return true
      }
      return false
    }
    const defaultFound = await resolveWithRetries('default')
    if (defaultFound) {
      await sendProbe(service.createWebSocket(url))
      assert.deepEqual(connects, ['absent'])
      assert.equal(tokens, 1)
      console.log('Production WSS in default mode: one CONNECT, one application token, acknowledgement received')
    }

    await setProxy({ mode: 'system' })
    const systemFound = await resolveWithRetries('explicit system')
    if (systemFound) {
      await sendProbe(service.createWebSocket(url))
      assert.equal(connects.length, defaultFound ? 2 : 1)
      assert.equal(tokens, connects.length)
      console.log('Production WSS in explicit system mode: one CONNECT, one application token, acknowledgement received')
    }
    console.log(`OS discovery totals: ${connects.length} CONNECT, ${connections} target sessions, ${tokens} application tokens`)
    if (!defaultFound || !systemFound) {
      await setProxy({ mode: 'pac_script', pacScript: new URL('/control.pac', nativePac).href })
      const controlFound = await resolveWithRetries('injected PAC control')
      assert.ok(controlFound, 'Injected control could not resolve the same PAC fixture')
      await probe(expected)
      console.log('Injected control: same PAC resolved, CONNECT succeeded and acknowledged application token')
      throw new Error('One or more Chromium system modes did not discover the native PAC fixture')
    }
    return
  }

  console.log(`Unmodified default session route: ${summarizeSystemRoute(await chromium.resolveProxy(url))}`)
  await setProxy({ mode: 'system' })
  console.log(`Explicit system mode route: ${summarizeSystemRoute(await chromium.resolveProxy(url))}`)

  await setProxy({ mode: 'fixed_servers', proxyRules: `https=${httpAddress}` })
  await probe(`PROXY ${httpAddress}`)
  assert.deepEqual(connects, ['absent'])
  console.log('Injected fixed HTTP CONNECT: routed production WebSocket and received application data')

  // Use distinct PAC URLs so every change can be fetched fresh.
  const routes = new Map<string, string>()
  const pac = createServer((req, res) => {
    const route = routes.get(req.url ?? '')
    if (!route) {
      res.writeHead(404).end()
      return
    }
    res.setHeader('Content-Type', 'application/x-ns-proxy-autoconfig')
    res.end(`function FindProxyForURL(url, host) { return host === 'server.test' || host === '192.0.2.1' ? ${JSON.stringify(route)} : 'DIRECT'; }`)
  })
  const pacPort = await listen(pac)
  const setPac = async (path: string, route: string) => {
    routes.set(path, route)
    await setProxy({ mode: 'pac_script', pacScript: `http://127.0.0.1:${pacPort}${path}` })
  }
  await setPac('/http.pac', `PROXY ${httpAddress}`)
  await probe(`PROXY ${httpAddress}`)
  assert.deepEqual(connects, ['absent', 'absent'])
  console.log('Injected PAC HTTP CONNECT: routed production WebSocket and received application data')

  const python = spawn(process.env.PROXY_TEST_PYTHON ?? 'python', [socksScript, String(port)], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  try {
    const lines = createInterface({ input: python.stdout })
    const ready = Promise.race([
      once(lines, 'line'),
      once(python, 'exit').then(() => { throw new Error('pproxy exited before the checks completed') }),
    ])
    const [line] = await ready
    const [v4, v5] = JSON.parse(String(line)) as [number, number]
    assert.ok(v4 > 0 && v5 > 0 && v4 !== v5)
    const socks4 = `SOCKS 127.0.0.1:${v4}`
    await setPac('/socks4.pac', socks4)
    await probe(socks4, `wss://192.0.2.1:${port}/`)
    console.log('Injected PAC SOCKS4: IPv4 production WebSocket through pproxy received application data')
    const socks5 = `SOCKS5 127.0.0.1:${v5}`
    await setPac('/socks5.pac', socks5)
    await probe(socks5)
    console.log('Injected PAC SOCKS5: hostname production WebSocket through pproxy received application data')
    assert.deepEqual(connects, ['absent', 'absent'])
  } finally {
    python.stdin.end()
  }

  await setProxy({ mode: 'fixed_servers', proxyRules: `https=${httpAddress}` })
  requiresAuth = true
  const before = { connections, tokens }
  let loginEvents = 0
  app.on('login', (event, _contents, _details, _authInfo, callback) => {
    event.preventDefault()
    loginEvents++
    callback()
  })
  await assert.rejects(sendProbe(service.createWebSocket(url)), /407/)
  assert.deepEqual(connects, ['absent', 'absent', 'absent'])
  assert.deepEqual({ connections, tokens }, before)
  assert.equal(loginEvents, 0)
  console.log('Production HTTP Basic challenge: 407, no Chromium login event, no target connection or token')

  // Standalone library control. The production agent constructs its proxy URL from host and port.
  const challenges: Array<{ status: number; scheme: string }> = []
  const agent = new HttpsProxyAgent(`http://${httpAddress}`, {
    onProxyAuth: async ({ response, scheme }) => {
      challenges.push({ status: response.statusCode, scheme })
      assert.equal(response.statusCode, 407)
      assert.equal(scheme, 'Basic')
      return { headers: { 'Proxy-Authorization': expectedAuth } }
    },
  })
  try {
    await sendProbe(new WebSocket(url, { agent, ca: cert }))
    assert.deepEqual(challenges, [{ status: 407, scheme: 'Basic' }])
    assert.deepEqual(connects, ['absent', 'absent', 'absent', 'absent', 'valid'])
    assert.equal(tokens, before.tokens + 1)
  } finally {
    agent.destroy()
  }
  console.log('Standalone https-proxy-agent handled one 407 Basic challenge and opened a certificate-verified tunnel on retry')
}

const timeout = setTimeout(() => {
  console.error('Timed out exercising Electron proxy routes')
  app.exit(1)
}, 120_000)
main().then(() => {
  clearTimeout(timeout)
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
