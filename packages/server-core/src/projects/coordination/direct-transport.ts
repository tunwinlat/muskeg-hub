import { Agent, request } from 'node:https'
import type { IncomingMessage } from 'node:http'
import { debuglog } from 'node:util'
import type { CoordinationFetch } from './openai-completion.ts'

const HOST = 'api.openai.com'
const PATH = '/v1/responses'
const URL = `https://${HOST}${PATH}`
const MAX_RESPONSE_BYTES = 128 * 1024
const MAX_REQUEST_BYTES = 100 * 1024

function transportError(): Error {
  return new Error('COORDINATION_TRANSPORT_FAILED')
}

function responseBody(message: IncomingMessage): ReadableStream<Uint8Array> {
  const chunks = message[Symbol.asyncIterator]()
  let bytes = 0
  return new ReadableStream<Uint8Array>({
    start(controller) {
      message.on('error', () => controller.error(transportError()))
    },
    async pull(controller) {
      try {
        const { done, value } = await chunks.next()
        if (done) {
          if (!message.complete) throw transportError()
          controller.close()
          return
        }
        bytes += value.byteLength
        if (bytes > MAX_RESPONSE_BYTES) throw transportError()
        controller.enqueue(value)
      } catch {
        controller.error(transportError())
        message.destroy()
      }
    },
    cancel() {
      message.destroy()
    },
  }, { highWaterMark: 0 })
}

function makeTransport(loopback?: { port: number; ca: string }): CoordinationFetch {
  return async (url, init) => {
    const { body, signal } = init
    if (process.release.name !== 'node' || (!loopback && process.versions.bun) ||
        url !== URL || init.method !== 'POST' || init.redirect !== 'error' ||
        init.credentials !== 'omit' || !signal || signal.aborted || typeof body !== 'string' ||
        debuglog('http').enabled || debuglog('https').enabled) throw transportError()

    const authorization = new Headers(init.headers).get('authorization')
    const length = Buffer.byteLength(body)
    if (!authorization || !/^Bearer [A-Za-z0-9_-]{1,1024}$/.test(authorization) ||
        length > MAX_REQUEST_BYTES) throw transportError()

    // Pin routing to a fresh direct agent. Node's global agent can inherit proxy settings.
    const agentOptions = { keepAlive: false, maxCachedSessions: 0, proxyEnv: {} }
    const agent = new Agent(agentOptions)
    return new Promise<Response>((resolve, reject) => {
      let incoming: IncomingMessage | undefined
      const fail = () => reject(transportError())
      const outgoing = request({
        hostname: loopback ? '127.0.0.1' : HOST,
        port: loopback?.port ?? 443,
        servername: HOST,
        ca: loopback?.ca,
        rejectUnauthorized: true,
        path: PATH,
        method: 'POST',
        agent,
        maxHeaderSize: 16 * 1024,
        headers: {
          Host: HOST,
          Authorization: authorization,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
          'Content-Length': length,
        },
      }, (message) => {
        incoming = message
        message.once('close', cleanup)
        const encoding = message.headers['content-encoding']
        const contentType = message.headers['content-type']
        const contentLength = message.headers['content-length']
        if (message.statusCode !== 200 || typeof contentType !== 'string' ||
            (encoding !== undefined && encoding !== 'identity') ||
            Number(contentLength) > MAX_RESPONSE_BYTES) {
          fail()
          message.destroy()
          return
        }
        const headers = new Headers({ 'content-type': contentType })
        if (contentLength !== undefined) headers.set('content-length', contentLength)
        resolve(new Response(responseBody(message), { status: 200, headers }))
      })
      function cleanup() {
        signal?.removeEventListener('abort', abort)
        agent.destroy()
      }
      function abort() {
        fail()
        incoming?.destroy(transportError())
        outgoing.destroy()
      }
      outgoing.on('error', fail)
      outgoing.once('close', () => {
        if (!incoming) {
          fail()
          cleanup()
        }
      })
      signal.addEventListener('abort', abort, { once: true })
      outgoing.end(body)
    })
  }
}

/** Dormant until production provider configuration and retention are qualified. */
export const directCoordinationTransport = makeTransport()

const BUN_NETWORK_ENV = [
  'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy',
  'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY', 'NODE_DEBUG', 'NODE_DEBUG_NATIVE',
  'NODE_OPTIONS', 'BUN_CONFIG_VERBOSE_FETCH', 'BUN_JS_DEBUG', 'BUN_TRACE',
  'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', 'OTEL_TRACES_EXPORTER',
  'SSLKEYLOGFILE', 'NODE_TLS_REJECT_UNAUTHORIZED',
]

function hasAmbientBunNetworkSettings(): boolean {
  // Bun 1.3.14 may omit newly assigned variables when enumerating process.env.
  return BUN_NETWORK_ENV.some((key) => process.env[key] !== undefined) ||
    Object.keys(process.env).some((key) => /^(?:otel_|bun_.*(?:proxy|verbose|debug|trace))/i.test(key))
}

// Native networking can retain a setting after it is removed from process.env.
let bunNetworkSettingsSeen = Boolean(process.versions.bun) && hasAmbientBunNetworkSettings()

/** Trusted fixture seam. Socket destination is always IPv4 loopback. */
export function createLoopbackCoordinationTransportForTest(port: number, ca: string): CoordinationFetch {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !ca) throw transportError()
  const transport = makeTransport({ port, ca })
  return (url, init) => {
    // Bun can consult the ambient proxy even with a fresh HTTPS agent.
    // Refuse before constructing the request, including for empty settings.
    if (process.versions.bun) {
      bunNetworkSettingsSeen = hasAmbientBunNetworkSettings() || bunNetworkSettingsSeen
      if (bunNetworkSettingsSeen) throw transportError()
    }
    return transport(url, init)
  }
}
