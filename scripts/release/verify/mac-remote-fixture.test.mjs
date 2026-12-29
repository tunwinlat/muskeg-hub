import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { createServer, get } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLoopbackTls } from './mac-remote-fixture.mjs'

test('synthetic certificate accepts its CA and rejects the system trust store', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mac-remote-fixture-'))
  const tls = createLoopbackTls(root)
  const server = createServer({ key: readFileSync(tls.key), cert: readFileSync(tls.cert) }, (_req, res) => res.end('ok'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const request = options => new Promise((resolve, reject) => {
    const req = get({ host: '127.0.0.1', port, ...options }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', reject)
  })
  try {
    assert.equal(await request({ ca: readFileSync(tls.ca) }), 200)
    await assert.rejects(request({}), /certificate|issuer|self.signed/i)
  } finally { await new Promise(resolve => server.close(resolve)) }
})
