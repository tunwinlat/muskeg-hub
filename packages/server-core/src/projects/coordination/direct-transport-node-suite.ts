import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import * as http from 'node:http'
import { createServer as createHttpServer, type Server } from 'node:http'
import { createServer as createHttpsServer, get as httpsGet, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { createLoopbackCoordinationTransportForTest } from './direct-transport.ts'
import { completeOpenAICoordination, OPENAI_COORDINATION_MODEL } from './openai-completion.ts'

import { createTlsFixture } from './direct-transport-fixture.ts'

const { key, cert } = createTlsFixture()
const isBun = Boolean(process.versions.bun)
const isRefusalFixture = process.env.COORDINATION_FIXTURE_ENV_CASE !== undefined

async function listen(server: Server | HttpsServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return (server.address() as AddressInfo).port
}

async function close(server: Server | HttpsServer) {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

const brief = 'synthetic coordination brief sentinel'
const apiKey = 'synthetic-coordination-token-sentinel'
const reply = JSON.stringify({
  object: 'response', status: 'completed', model: OPENAI_COORDINATION_MODEL,
  output: [{ type: 'message', role: 'assistant', status: 'completed', content: [
    { type: 'output_text', annotations: [], text: JSON.stringify({ reply: 'loopback reply' }) },
  ] }],
})

let sinkHits = 0
let sinkConnections = 0
let originConnections = 0
let fetchHits = 0
let originHits = 0
let fixturePort: number
let sinkPort: number
let mode = 'reply'
let body = ''
let authorization: string | undefined
let host: string | undefined
let path: string | undefined
let peer: string | undefined
let socketClosed: Promise<void>
let notifyClosed: () => void
let notifyBody: () => void = () => {}

const sink = createHttpServer((_req, res) => {
  sinkHits++
  res.writeHead(502).end()
})
sink.on('connection', () => { sinkConnections++ })
sink.on('connect', (_req, socket) => {
  sinkHits++
  socket.destroy()
})

const origin = createHttpsServer({ key, cert }, (req, res) => {
  originHits++
  socketClosed = new Promise<void>((resolve) => { notifyClosed = resolve })
  res.once('close', notifyClosed)
  authorization = req.headers.authorization
  host = req.headers.host
  path = req.url
  peer = req.socket.remoteAddress
  body = ''
  req.setEncoding('utf8')
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    if (mode === 'redirect') {
      res.writeHead(307, { Location: `http://127.0.0.1:${sinkPort}/redirect` }).end()
      return
    }
    res.setHeader('content-type', 'application/json')
    if (mode === 'oversize') {
      res.write('x'.repeat(128 * 1024 + 1))
      return
    }
    if (mode === 'hold') {
      res.write('{')
      notifyBody()
      return
    }
    res.write(reply.slice(0, 30))
    res.end(reply.slice(30))
  })
})

origin.on('connection', () => { originConnections++ })

const proxyKeys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy',
  'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY']
const previousEnv = new Map(proxyKeys.map((key) => [key, process.env[key]]))
const previousFetch = globalThis.fetch
let restoreGlobalProxy: (() => void) | undefined

before(async () => {
  fixturePort = await listen(origin)
  sinkPort = await listen(sink)
  if (!isBun) {
    for (const key of proxyKeys) process.env[key] = `http://127.0.0.1:${sinkPort}`
    process.env.NO_PROXY = process.env.no_proxy = ''
    process.env.NODE_USE_ENV_PROXY = '1'
    const proxySupport = http as typeof http & { setGlobalProxyFromEnv?: () => () => void }
    restoreGlobalProxy = proxySupport.setGlobalProxyFromEnv?.()
    if (restoreGlobalProxy) {
      // Positive control. The global HTTPS agent must hit the synthetic proxy.
      await new Promise<void>((resolve, reject) => {
        httpsGet(`https://127.0.0.1:${fixturePort}/control`, (res) => {
          res.destroy()
          reject(new Error('global proxy control unexpectedly reached origin'))
        }).once('error', () => resolve())
      })
      assert.equal(sinkHits, 1)
      sinkHits = 0
    }
  }
  globalThis.fetch = Object.assign(async () => {
    fetchHits++
    throw new Error('unexpected global fetch')
  }, { preconnect: previousFetch.preconnect })
})

after(async () => {
  globalThis.fetch = previousFetch
  restoreGlobalProxy?.()
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await Promise.all([close(origin), close(sink)])
})

function complete(signal = new AbortController().signal) {
  return completeOpenAICoordination(createLoopbackCoordinationTransportForTest(fixturePort, cert), {
    configuredModel: OPENAI_COORDINATION_MODEL, apiKey, brief, signal,
    deadline: Date.now() + 3000, beforeDispatch: () => true,
  })
}

if (!isRefusalFixture) test('posts the approved brief over direct TLS and does not follow or retry a redirect', async () => {
  assert.equal(await complete(), 'loopback reply')
  assert.equal(originHits, 1)
  assert.equal(peer, '127.0.0.1')
  assert.equal(host, 'api.openai.com')
  assert.equal(path, '/v1/responses')
  assert.equal(authorization, `Bearer ${apiKey}`)
  const payload = JSON.parse(body)
  assert.equal(payload.input, brief)
  assert.equal(payload.store, false)
  assert.deepEqual(payload.tools, [])

  mode = 'redirect'
  await assert.rejects(complete(), /COORDINATION_PROVIDER_FAILED/)
  await socketClosed
  assert.equal(originHits, 2)
  assert.equal(sinkHits, 0)
  assert.equal(fetchHits, 0)
})

if (!isBun) test('terminates an oversized stream and a cancelled in-flight response', async () => {
  mode = 'oversize'
  await assert.rejects(complete(), /COORDINATION_PROVIDER_FAILED/)
  await socketClosed

  mode = 'hold'
  const controller = new AbortController()
  const started = new Promise<void>((resolve) => { notifyBody = resolve })
  const outcome = assert.rejects(complete(controller.signal), /COORDINATION_STOPPED/)
  await started
  controller.abort()
  await outcome
  await socketClosed
  assert.equal(originHits, 4)
  assert.equal(sinkHits, 0)
  assert.equal(fetchHits, 0)
})

if (isBun && !isRefusalFixture) {
  test('rejects an origin with an untrusted TLS certificate before sending the request', async () => {
    const unrelated = createTlsFixture()
    const hitsBefore = originHits
    const transport = createLoopbackCoordinationTransportForTest(fixturePort, unrelated.cert)
    await assert.rejects(transport('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', credentials: 'omit', body: '{}',
      headers: { authorization: `Bearer ${apiKey}` }, signal: new AbortController().signal,
    }), /COORDINATION_TRANSPORT_FAILED/)
    assert.equal(originHits, hitsBefore)
    assert.equal(sinkHits, 0)
  })
}

if (isBun && isRefusalFixture) {
  test('refuses ambient proxy and tracing settings synchronously before contacting either listener', async () => {
    const transport = createLoopbackCoordinationTransportForTest(fixturePort, cert)
    const proxy = `http://127.0.0.1:${sinkPort}`
    const cases: [string, string][] = [
      ...proxyKeys.map((key): [string, string] => [key, proxy]),
      ['NO_PROXY', ''], ['NODE_DEBUG', 'http,https'], ['NODE_DEBUG_NATIVE', 'TLS'],
      ['NODE_OPTIONS', '--trace-tls'], ['BUN_CONFIG_VERBOSE_FETCH', 'curl'],
      ['OTEL_EXPORTER_OTLP_ENDPOINT', proxy], ['SSLKEYLOGFILE', 'synthetic-unused'],
      ['NODE_TLS_REJECT_UNAUTHORIZED', '0'],
    ]
    const selectedCase = process.env.COORDINATION_FIXTURE_ENV_CASE
    const selected = cases.find(([key, value]) =>
      (selectedCase === key && value !== '') || (selectedCase === 'NO_PROXY_EMPTY' && key === 'NO_PROXY' && value === ''))
    assert.ok(selected)
    const [key, value] = selected
    const send = () => transport('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', credentials: 'omit', body: '{}',
      headers: { authorization: `Bearer ${apiKey}` }, signal: new AbortController().signal,
    })
    process.env[key] = value
    try {
      assert.throws(send, /^Error: COORDINATION_TRANSPORT_FAILED$/, key)
      assert.equal(process.env[key], value)
    } finally {
      delete process.env[key]
    }
    assert.throws(send, /^Error: COORDINATION_TRANSPORT_FAILED$/, key)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(originConnections, 0)
    assert.equal(sinkConnections, 0)
    assert.equal(originHits, 0)
    assert.equal(sinkHits, 0)
    assert.equal(fetchHits, 0)
  })

}
