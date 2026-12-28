import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { openFixture, owner } from './windows-installer-journal.fixture.ts'

const worker = fileURLToPath(new URL('./windows-installer-journal.fixture.ts', import.meta.url))
type Mode = NonNullable<Parameters<typeof openFixture>[2]>

function profile() {
  const path = join(mkdtempSync(join(tmpdir(), 'muskeg-settings-journal-')), 'profile.sqlite')
  const ended = new Set<string>()
  return { path, ended, open: (mode?: Mode) => openFixture(path, ended, mode) }
}

function invoke(path: string, id: string, mode: Mode = {}) {
  const result = spawnSync(process.execPath, [worker], {
    input: JSON.stringify({ database: path, id, mode }), encoding: 'utf8', timeout: 10_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout) as { result: string; consents: number }
}

async function crash(path: string, id: string, where: NonNullable<Mode['pause']>) {
  const child = spawn(process.execPath, [worker], { stdio: ['pipe', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', block => { errors += block })
  child.stdin.end(JSON.stringify({ database: path, id, mode: { pause: where } }))
  const timeout = setTimeout(() => child.kill(), 10_000)
  try {
    const result = await Promise.race([once(lines, 'line'), closed.then(() => [])])
    assert.ok(result[0], errors)
    assert.deepEqual(JSON.parse(result[0]), { paused: where, consents: 1 })
    assert.equal(child.kill(), true)
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) child.kill()
    lines.close()
    await closed
  }
}

function issue(f: ReturnType<typeof openFixture>, action: 'install' | 'update' | 'rollback',
  nonce?: string, provider: 'muse' | 'antigravity' = 'muse') {
  const id = f.installer.issue(owner, provider, action, nonce)
  assert.ok(id)
  return id
}

test('refuses wrong helper, foreign local session and replay before consent', () => {
  const p = profile()
  const f = p.open()
  try {
    const id = issue(f, 'install')
    assert.deepEqual(invoke(p.path, id, { badHelper: true }), { result: 'refused', consents: 0 })
    assert.deepEqual(invoke(p.path, id, { binding: { ...owner, session: 'foreign' } }),
      { result: 'refused', consents: 0 })
    assert.deepEqual(invoke(p.path, id), { result: 'activated', consents: 1 })
    assert.deepEqual(invoke(p.path, id), { result: 'refused', consents: 0 })
    assert.equal(f.installer.status('muse').release, 'muse-1')
  } finally { f.journal.close() }
})

test('a killed update transaction preserves the previous activation and only its orphan stage is cleaned', async () => {
  const p = profile()
  const f = p.open()
  const prior = issue(f, 'install')
  const unrelated = issue(f, 'install', undefined, 'antigravity')
  assert.equal(invoke(p.path, prior).result, 'activated')
  assert.equal(invoke(p.path, unrelated).result, 'activated')
  const intended = issue(f, 'update')
  const previous = f.installer.status('muse')
  f.journal.close()
  await crash(p.path, intended, 'before-commit')
  const reopened = p.open()
  try {
    assert.deepEqual(reopened.installer.status('muse'), previous)
    const hasStage = (id: string) => !!reopened.journal.db.prepare('SELECT 1 FROM stages WHERE id = ?').get(id)
    assert.equal(hasStage(intended), true)
    assert.equal(reopened.installer.cleanAbandoned(intended, owner), false)
    p.ended.add(intended)
    assert.equal(reopened.installer.cleanAbandoned(intended, { ...owner, workspace: 'foreign' }), false)
    assert.equal(reopened.installer.cleanAbandoned(intended, owner), true)
    assert.equal(reopened.installer.cleanAbandoned(intended, owner), false)
    assert.equal(hasStage(intended), false)
    assert.equal(hasStage(prior), true)
    assert.equal(hasStage(unrelated), true)
    assert.equal(reopened.installer.status('antigravity').release, 'antigravity-1')
    assert.deepEqual(invoke(p.path, intended), { result: 'refused', consents: 0 })
  } finally { reopened.journal.close() }
})

test('a crash after activation requires fresh consent and rejects an exact stale rollback', async () => {
  const p = profile()
  const f = p.open()
  const prior = issue(f, 'install')
  assert.equal(invoke(p.path, prior).result, 'activated')
  const old = f.installer.status('muse')
  const update = issue(f, 'update')
  f.journal.close()
  await crash(p.path, update, 'checking')
  const recovery = p.open()
  try {
    const pending = recovery.installer.status('muse')
    assert.equal(pending.release, 'muse-2')
    assert.equal(pending.available, false)
    assert.notEqual(pending.nonce, old.nonce)
    assert.equal(recovery.installer.issue(owner, 'muse', 'rollback', pending.nonce), undefined)
    p.ended.add(update)
    assert.equal(recovery.installer.cleanAbandoned(update, owner), false)
    assert.equal(recovery.installer.issue(owner, 'muse', 'rollback', old.nonce), undefined)
    assert.deepEqual(invoke(p.path, update), { result: 'refused', consents: 0 })
    const cancelled = issue(recovery, 'rollback', pending.nonce)
    assert.deepEqual(invoke(p.path, cancelled, { cancel: true }), { result: 'consent-cancelled', consents: 1 })
    assert.deepEqual(recovery.installer.status('muse'), pending)
    const accepted = issue(recovery, 'rollback', pending.nonce)
    const stale = issue(recovery, 'rollback', pending.nonce)
    assert.deepEqual(invoke(p.path, accepted), { result: 'rolled-back', consents: 1 })
    assert.equal(recovery.installer.status('muse').release, 'muse-1')
    assert.deepEqual(invoke(p.path, stale), { result: 'refused', consents: 0 })
  } finally { recovery.journal.close() }
})

test('health rollback revalidates predecessor bytes, publisher and catalog in the consented transaction', () => {
  for (const reason of ['unchanged', 'corrupt', 'publisher', 'revoked', 'expired'] as const) {
    const p = profile()
    const f = p.open()
    try {
      const prior = issue(f, 'install')
      assert.equal(invoke(p.path, prior).result, 'activated')
      if (reason === 'corrupt') {
        f.journal.db.prepare('UPDATE stages SET bytes = ? WHERE id = ?').run(Buffer.from('muse-0'), prior)
      }
      const update = issue(f, 'update')
      const result = invoke(p.path, update, {
        unhealthy: true, badPublisher: reason === 'publisher' ? 'muse-1' : undefined,
        revokedRelease: reason === 'revoked' ? 'muse-1' : undefined, expireDuringHealth: reason === 'expired',
      })
      assert.deepEqual(result, {
        result: reason === 'unchanged' ? 'rolled-back' : reason === 'expired' ? 'refused' : 'unavailable',
        consents: 1,
      })
      const active = f.installer.status('muse')
      assert.equal(active.release, reason === 'unchanged' ? 'muse-1' : 'muse-2')
      assert.equal(active.available, reason === 'unchanged')
    } finally { f.journal.close() }
  }
})
