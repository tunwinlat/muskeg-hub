import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'
import { request } from 'node:http'
import { blockedProviderResults, probeProviders, stageCodexProfile, startCodexModelFixture } from './v106-installed-acceptance-providers.mjs'

test('all nine provider rows remain blocked without installed observations', () => {
  const rows = blockedProviderResults()
  assert.equal(rows.length, 9)
  assert.equal(new Set(rows.map(row => row.id)).size, 9)
  assert.ok(rows.every(row => row.status === 'blocked' && row.evidence))
  assert.notEqual(rows[0].evidence, rows[3].evidence)
})

test('profile staging is fresh, loopback-only and refuses escape or overwrite', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'v106-provider-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = path.join(root, 'home'), parent = path.join(home, 'profiles')
  await mkdir(parent, { recursive: true })
  const profile = path.join(parent, 'codex')
  await stageCodexProfile(home, profile, 12345)
  const config = await readFile(path.join(profile, 'config.toml'), 'utf8')
  assert.match(config, /base_url = "http:\/\/127\.0\.0\.1:12345\/v1"/)
  await assert.rejects(stageCodexProfile(home, profile, 12345))
  await assert.rejects(stageCodexProfile(home, path.join(root, 'escape'), 12345))
  await symlink(root, path.join(parent, 'link'), 'dir')
  await assert.rejects(stageCodexProfile(home, path.join(parent, 'link', 'escape'), 12345))
  await assert.rejects(stageCodexProfile(home, path.join(parent, 'bad'), 0))
})

test('model fixture responds, requests approval, holds, and closes without retaining inputs', { timeout: 5000 }, async () => {
  const fixture = await startCodexModelFixture()
  const url = `http://127.0.0.1:${fixture.port}/v1/responses`
  const send = body => fetch(url, { method: 'POST', body: JSON.stringify(body) })
  try {
    assert.equal((await fetch(url)).status, 404)
    assert.equal(fixture.count(), 1)
    const response = await send({ input: 'synthetic private input' })
    assert.match(await response.text(), /Synthetic fixture complete/)
    fixture.setPhase('permission')
    assert.equal((await send({ tools: [] })).status, 422)
    const approval = await send({ tools: [{ name: 'shell_command' }] })
    assert.match(await approval.text(), /call_fixture/)
    fixture.setPhase('hold')
    const pending = send({ input: 'another synthetic input' })
    while (!fixture.isHeld()) await new Promise(resolve => setTimeout(resolve, 10))
    assert.throws(() => fixture.setPhase('execute'))
    fixture.release()
    assert.equal((await pending).status, 503)
    assert.equal(fixture.count(), 5)
  } finally { await fixture.close() }
})

// Evaluate the exact renderer expression against a bounded fake API. This tests
// the adapter only; it is never recorded as installed provider acceptance.
test('read-only provider inventory binds the attachment and never promotes blocked rows', async () => {
  let token = 'attachment', calls = []
  const api = {
    getTransportConnectionState: async () => ({ status: 'connected', nativeSetupWorkspaceId: 'workspace', nativeSetupAttachment: token }),
    listLlmConnections: async () => { calls.push('list'); return [{ providerType: 'codex', secret: 'never returned' }, { providerType: 'muse' }] },
  }
  const cdp = { evaluate: expression => runInNewContext(expression, { window: { electronAPI: api } }) }
  const result = await probeProviders({ cdp, workspaceId: 'workspace' })
  assert.equal(result.observation.status, 'pass')
  assert.equal(JSON.stringify(result.observation.counts), JSON.stringify({ codex: 1, muse: 1, antigravity: 0 }))
  assert.equal(JSON.stringify(result).includes('never returned'), false)
  assert.deepEqual(calls, ['list'])
  assert.equal(result.directPreflight.status, 'blocked')
  assert.match(result.directPreflight.evidence, /missing or invalid/)
  assert.ok(result.results.every(row => row.status === 'blocked'))
  assert.equal(new Set(result.results.map(row => row.evidence)).size, 9)
  api.listLlmConnections = async () => { token = 'replacement'; return [] }
  assert.equal((await probeProviders({ cdp, workspaceId: 'workspace' })).observation.status, 'blocked')
  api.listLlmConnections = async () => { throw new Error('unavailable') }
  assert.equal((await probeProviders({ cdp, workspaceId: 'workspace' })).observation.status, 'blocked')
  await assert.rejects(probeProviders({ cdp, workspaceId: '' }))
})

test('a split-body hold reserves its slot before a concurrent request and retires by identity', { timeout: 5000 }, async () => {
  const fixture = await startCodexModelFixture()
  const url = `http://127.0.0.1:${fixture.port}/v1/responses`
  const until = async predicate => { while (!predicate()) await new Promise(resolve => setTimeout(resolve, 5)) }
  let first
  try {
    fixture.setPhase('hold')
    let firstStatus
    first = request(url, { method: 'POST' }, response => { firstStatus = response.statusCode; response.resume() })
    first.on('error', () => {})
    first.write('{"input":')
    await until(() => fixture.count() === 1)
    assert.equal(fixture.isHeld(), false)
    assert.throws(() => fixture.setPhase('execute'))
    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 409)
    first.end('"synthetic"}')
    await until(() => fixture.isHeld())
    fixture.release()
    await until(() => firstStatus === 503)
    const next = fetch(url, { method: 'POST', body: '{}' })
    await until(() => fixture.isHeld())
    // Any delayed close from the first request must leave this hold intact.
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(fixture.isHeld(), true)
    assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 409)
    fixture.release()
    assert.equal((await next).status, 503)
    assert.equal(fixture.count(), 4)
  } finally { first?.destroy(); await fixture.close() }
})

test('direct policy is advisory, bound to the attachment, and never enables dispatch', async () => {
  let attachment = 'one', args
  const api = {
    getTransportConnectionState: async () => ({ status: 'connected', nativeSetupWorkspaceId: 'w', nativeSetupAttachment: attachment }),
    listLlmConnections: async () => [{ providerType: 'codex' }],
    getWorkspacePrivacyPolicy: async (...a) => {
      args = a
      return { windowsDirect: [{ connectionSlug: 'fixture', provider: 'codex', model: 'synthetic', availability: 'limited', providerHistory: true, outsideWorkspace: true, canCreatePublic: true, canCreateStandard: false }] }
    },
  }
  const cdp = { evaluate: expression => runInNewContext(expression, { window: { electronAPI: api } }) }
  const observed = await probeProviders({ cdp, workspaceId: 'w' })
  assert.equal(JSON.stringify(args), JSON.stringify(['one', 'w']))
  assert.equal(observed.directPreflight.status, 'blocked')
  assert.equal(JSON.stringify(observed.directPreflight.counts), JSON.stringify({ total: 1, publicEligible: 1 }))
  assert.ok(observed.results.every(row => row.status === 'blocked'))
  api.getWorkspacePrivacyPolicy = async () => ({ windowsDirect: [{ canCreatePublic: true }] })
  assert.match((await probeProviders({ cdp, workspaceId: 'w' })).directPreflight.evidence, /missing or invalid/)
  api.getWorkspacePrivacyPolicy = async () => { attachment = 'two'; return { windowsDirect: [] } }
  const changed = await probeProviders({ cdp, workspaceId: 'w' })
  assert.equal(changed.observation.status, 'blocked')
  assert.equal(changed.directPreflight.status, 'blocked')
  assert.equal(changed.directPreflight.counts, undefined)
})
