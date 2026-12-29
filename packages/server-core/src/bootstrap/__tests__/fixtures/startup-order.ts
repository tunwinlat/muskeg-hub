import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { request } from 'node:http'
import { createServer, type AddressInfo, type Server } from 'node:net'
import { join } from 'node:path'
import WebSocket from 'ws'
import { CONFIG_DIR } from '@craft-agent/shared/config/paths'
import { PROTOCOL_VERSION } from '@craft-agent/shared/protocol'
import { bootstrapServer, type ServerBootstrapOptions } from '../../headless-start'
import type { WsRpcServer } from '../../../transport/server'

const token = 'test-only-bootstrap-startup-token-4bcd'
const lockFile = join(CONFIG_DIR, '.server.lock')
const scenario = process.argv[2]

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

function upgradeStatus(port: number): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const upgrade = request({
      host: '127.0.0.1',
      port,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': Buffer.alloc(16).toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    upgrade.once('upgrade', (_res, socket) => {
      socket.destroy()
      reject(new Error('WebSocket accepted before readiness'))
    })
    upgrade.once('error', reject)
    upgrade.end()
  })
}

function connect(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url)
    client.on('error', reject)
    client.once('open', () => {
      client.send(JSON.stringify({ id: 'test', type: 'handshake', protocolVersion: PROTOCOL_VERSION, token }))
    })
    client.once('message', data => {
      client.close()
      if (JSON.parse(data.toString()).type === 'handshake_ack') resolve()
      else reject(new Error('Unexpected handshake response'))
    })
  })
}

const manager = { getSessionPrivacy: () => undefined }
let serviceStarts = 0
let serviceStops = 0
let managerCreated = 0
let managerCleaned = 0
let rpcPort = 0
const options: ServerBootstrapOptions<typeof manager, undefined> = {
  rpcPort: 0,
  bindBeforeInitialization: true,
  serverToken: token,
  rpcHost: '127.0.0.1',
  createSessionManager: () => {
    managerCreated++
    return manager
  },
  initModelRefreshService: () => ({
    startAll: () => { serviceStarts++ },
    stopAll: () => { serviceStops++ },
  }),
  cleanupSessionManager: () => { managerCleaned++ },
  bindRpcServer: (_manager, server) => { rpcPort = (server as WsRpcServer).port },
  createHandlerDeps: () => undefined,
  registerAllRpcHandlers: () => undefined,
  setSessionEventSink: () => undefined,
  initializeSessionManager: async () => {},
}

if (scenario === 'occupied port') {
  const occupied = createServer()
  const port = await listen(occupied)
  try {
    await assert.rejects(bootstrapServer({ ...options, rpcPort: port }), { code: 'EADDRINUSE' })
    assert.deepEqual([managerCreated, managerCleaned, serviceStarts, serviceStops], [0, 0, 0, 0])
    assert.equal(existsSync(lockFile), false)
  } finally {
    await close(occupied)
  }
} else if (scenario === 'failed initialization') {
  await assert.rejects(bootstrapServer({
    ...options,
    initializeSessionManager: async () => { throw new Error('test initialization failure') },
  }), /test initialization failure/)
  assert.deepEqual([managerCreated, managerCleaned, serviceStarts, serviceStops], [1, 1, 0, 1])
  assert.equal(existsSync(lockFile), false)
  const cleanListener = createServer()
  await listen(cleanListener, rpcPort)
  await close(cleanListener)
} else {
  assert.equal(scenario, 'paused initialization')
  const startedInitializing = Promise.withResolvers<void>()
  const allowReady = Promise.withResolvers<void>()
  let requests = 0
  const boot = bootstrapServer({
    ...options,
    httpHandler: (_req, res) => {
      requests++
      res.end('ready')
    },
    initializeSessionManager: () => {
      startedInitializing.resolve()
      return allowReady.promise
    },
  })
  await Promise.race([boot, startedInitializing.promise])
  try {
    assert.notEqual(rpcPort, 0)
    const response = await fetch(`http://127.0.0.1:${rpcPort}/health`)
    assert.equal(response.status, 503)
    assert.equal(requests, 0)
    assert.equal(await upgradeStatus(rpcPort), 503)
    assert.equal(serviceStarts, 0)
  } finally {
    allowReady.resolve()
    const instance = await boot
    try {
      const response = await fetch(`http://127.0.0.1:${rpcPort}/health`)
      assert.equal(await response.text(), 'ready')
      assert.equal(requests, 1)
      await connect(`ws://127.0.0.1:${rpcPort}`)
      assert.equal(serviceStarts, 1)
    } finally {
      await instance.stop()
    }
  }
}
