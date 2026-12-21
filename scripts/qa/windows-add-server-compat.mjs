import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const productTransport = join(process.env.QA_PRODUCT, 'packages', 'server-core', 'src', 'transport', 'server.ts')
const { WsRpcServer } = await import(pathToFileURL(productTransport).href)
const server = new WsRpcServer({
  host: '127.0.0.1',
  port: Number(process.env.QA_PORT),
  requireAuth: true,
  validateToken: async value => value === process.env.QA_TOKEN,
  serverId: 'synthetic-compatibility-peer',
  tls: { cert: readFileSync(process.env.QA_CERT), key: readFileSync(process.env.QA_KEY) },
})
await server.listen()
