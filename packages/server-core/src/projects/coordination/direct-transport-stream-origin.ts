import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { performance } from 'node:perf_hooks'
import { createTlsFixture } from './direct-transport-fixture.ts'

if (process.versions.bun) throw new Error('TLS origin requires Node.js')

const { key, cert } = createTlsFixture()
const watchdog = setTimeout(() => {
  console.error('TLS origin did not observe peer closure within 4 seconds')
  process.exit(1)
}, 4000)

const origin = createServer({ key, cert }, (request, response) => {
  request.resume()
  request.once('end', () => {
    const started = performance.now()
    request.socket.once('close', () => {
      if (response.writableEnded) process.exit(1)
      console.log(JSON.stringify({ closeMs: Math.round(performance.now() - started) }))
      // Close the listener only after the peer socket has closed on its own.
      origin.close(() => clearTimeout(watchdog))
    })
    response.setHeader('content-type', 'application/json')
    response.write(Buffer.alloc(129 * 1024, 'x'))
    // Leave the chunked response open so the client must terminate it.
  })
})

origin.listen(0, '127.0.0.1', () => {
  console.log(JSON.stringify({ port: (origin.address() as AddressInfo).port, cert }))
})
