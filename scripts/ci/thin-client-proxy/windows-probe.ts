import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { connect, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { app, session } from 'electron'
import { WebSocketServer } from 'ws'
import { installRemoteTls } from '../../../apps/electron/src/main/remote-tls/electron'
import { WsRpcClient } from '../../../packages/server-core/src/transport/client'
import { deserializeEnvelope, serializeEnvelope } from '../../../packages/server-core/src/transport/codec'

const [dir, profile, port, phase] = process.argv.slice(-4)
assert.ok(dir && profile && Number(port) > 0 && ['baseline', 'native'].includes(phase))
app.setPath('userData', profile)

async function main(): Promise<void> {
  await app.whenReady()
  const chromium = session.defaultSession
  const service = installRemoteTls()
  const target = createHttpsServer({
    cert: readFileSync(join(dir, 'server.pem')),
    key: readFileSync(join(dir, 'server.key')),
  })
  target.listen(0, '127.0.0.1')
  await once(target, 'listening')
  const authority = `server.test:${(target.address() as AddressInfo).port}`
  const url = `wss://${authority}/`
  const token = 'synthetic-token'
  let upgrades = 0
  let handshakes = 0
  let requests = 0
  let connects = 0
  const wss = new WebSocketServer({ server: target })
  wss.on('connection', socket => {
    upgrades++
    socket.on('message', data => {
      const envelope = deserializeEnvelope(data.toString())
      if (envelope.type === 'handshake' && envelope.token === token) {
        handshakes++
        socket.send(serializeEnvelope({ id: envelope.id, type: 'handshake_ack', clientId: 'fixture-client' }))
      } else if (envelope.type === 'request' && envelope.channel === 'fixture:ping' && handshakes === upgrades) {
        requests++
        socket.send(serializeEnvelope({ id: envelope.id, type: 'response', result: 'pong' }))
      } else {
        socket.close(1008)
      }
    })
  })
  const proxy = createServer((_req, res) => res.writeHead(403).end())
  proxy.on('connect', (req, client, head) => {
    if (req.url !== authority || req.headers['proxy-authorization'] !== undefined) {
      client.destroy()
      return
    }
    connects++
    const upstream = connect((target.address() as AddressInfo).port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
    client.on('close', () => upstream.destroy())
  })
  proxy.listen(Number(port), '127.0.0.1')
  await once(proxy, 'listening')

  console.log(`Electron ${process.versions.electron} / ${process.platform} / ${process.arch} / ${phase}`)
  const expected = phase === 'baseline' ? 'DIRECT' : `PROXY 127.0.0.1:${port}`
  for (const mode of ['default', 'explicit system']) {
    if (mode === 'explicit system') {
      await chromium.setProxy({ mode: 'system' })
      await chromium.closeAllConnections()
      await chromium.forceReloadProxyConfig()
    }
    assert.ok(await chromium.resolveProxy(url) === expected, `${mode} did not resolve the expected ${phase} route`)
    if (phase === 'baseline') {
      console.log(`${mode}: DIRECT`)
      continue
    }
    const client = new WsRpcClient(url, {
      mode: 'remote', token, autoReconnect: false, requestTimeout: 5_000,
      webSocketFactory: targetUrl => service.createWebSocket(targetUrl),
    })
    try {
      assert.equal(await client.invoke('fixture:ping'), 'pong')
    } finally {
      client.destroy()
    }
    const count = mode === 'default' ? 1 : 2
    assert.deepEqual({ connects, upgrades, handshakes, requests }, {
      connects: count, upgrades: count, handshakes: count, requests: count,
    })
    console.log(`${mode}: native proxy selected, CONNECT and authenticated RPC ping acknowledged`)
  }
  console.log(`${phase} totals: ${connects} CONNECT, ${upgrades} WSS upgrades, ${handshakes} RPC handshakes, ${requests} RPC pings`)
}

const timeout = setTimeout(() => app.exit(1), 40_000)
main().then(() => {
  clearTimeout(timeout)
  app.exit(0)
}).catch(error => {
  console.error(error)
  app.exit(1)
})
