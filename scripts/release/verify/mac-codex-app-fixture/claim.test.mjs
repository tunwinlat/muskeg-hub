import { test, expect } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFixtureClaim } from './claim.mjs'

function fixture(broker) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'claim-')))
  const controllerHome = join(root, 'controller')
  const stage = join(root, 'stage')
  mkdirSync(controllerHome, { mode: 0o700 })
  mkdirSync(stage, { mode: 0o700 })
  const record = { version: 1, sessionId: 'session', workspaceId: 'workspace', connectionSlug: 'codex', stage, controllerHome, broker }
  const path = join(root, 'session.json')
  const write = value => writeFileSync(path, JSON.stringify(value), { mode: 0o600 })
  write(record)
  return { root, record, path, write }
}

test('claims once, binds every tuple field and rechecks live worker', async () => {
  let live = true
  let onLease = () => {}
  let record
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    if (!live || req.headers.get('authorization') !== 'Bearer fixture') return new Response(null, { status: 503 })
    onLease()
    return Response.json({ sessionId: record.sessionId, workspaceId: record.workspaceId, connectionSlug: record.connectionSlug, stage: record.stage, generation: 'one' })
  } })
  const f = fixture({ url: `http://127.0.0.1:${server.port}/fixture-lease`, bearer: 'fixture', generation: 'one' })
  record = f.record
  try {
    await expect(createFixtureClaim(f.root)({ ...record, sessionId: 'other' })).rejects.toThrow()
    const claim = createFixtureClaim(f.root)
    const lease = await claim(record)
    await lease.check(record)
    await expect(claim(record)).rejects.toThrow()
    await expect(lease.check({ ...record, connectionSlug: 'other' })).rejects.toThrow()
    live = false
    await expect(lease.check(record)).rejects.toThrow()
    live = true
    onLease = () => unlinkSync(f.path)
    await lease.check(record)
    expect(() => lease.assertCurrent(record)).toThrow()
  } finally { server.stop(true) }
})

test('rejects unsafe mode, extra fields and malformed endpoint', async () => {
  const { root, record, path, write } = fixture({ url: 'http://localhost:1234/fixture-lease', bearer: 'x', generation: 'one' })
  chmodSync(path, 0o644)
  await expect(createFixtureClaim(root)(record)).rejects.toThrow()
  chmodSync(path, 0o600)
  write({ ...record, extra: true })
  await expect(createFixtureClaim(root)(record)).rejects.toThrow()
  write(record)
  await expect(createFixtureClaim(root)(record)).rejects.toThrow()
})

test('rejects a symlink record', async () => {
  const { root, record, path } = fixture({ url: 'http://127.0.0.1:1234/fixture-lease', bearer: 'x', generation: 'one' })
  renameSync(path, path + '.actual')
  symlinkSync(path + '.actual', path)
  await expect(createFixtureClaim(root)(record)).rejects.toThrow()
})
