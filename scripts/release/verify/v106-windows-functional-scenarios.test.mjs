import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { blockedFunctionalResults, candidateWindowsFunctionalPreflight, observeWindowsFunctionalPreflight } from './v106-windows-functional-scenarios.mjs'
import { candidateCallParams } from './v106-installed-acceptance-cdp.mjs'

const workspaceId = 'workspace', workspaceRoot = 'C:\\fixture\\workspace'
function fixture() {
  let token = 'attachment', selected = workspaceId
  const calls = []
  const api = {
    getTransportConnectionState: async () => ({ mode: 'local', status: 'connected', nativeSetupWorkspaceId: workspaceId, nativeSetupAttachment: token }),
    getWindowWorkspace: async () => selected,
    getWorkspaces: async () => [{ id: workspaceId, rootPath: workspaceRoot, remoteServer: null }],
    windowsDirectTrust: async (...args) => { calls.push(args); return ['codex', 'muse', 'antigravity'].map(provider => ({ provider })) },
    getWorkspacePrivacyPolicy: async () => ({ strictAvailable: false, windowsDirect: [{ provider: 'muse', connectionSlug: 'test', model: 'fixture', availability: 'limited', providerHistory: true, outsideWorkspace: true, canCreatePublic: true, canCreateStandard: false, acknowledged: false }] }),
  }
  return { api, calls, setToken: v => { token = v }, setSelected: v => { selected = v }, cdp: { call: (action, ...args) => {
    assert.equal(action, 'windows-functional-preflight')
    const url = 'file:///renderer/index.html?workspaceId=workspace'
    const params = candidateCallParams('object-id', url, candidateWindowsFunctionalPreflight, args)
    const fn = vm.runInNewContext(`(${params.functionDeclaration})`, { window: { electronAPI: api }, location: { href: url } })
    return fn(...params.arguments.map(a => a.value))
  } } }
}
const observe = f => observeWindowsFunctionalPreflight({ cdp: f.cdp, workspaceId, workspaceRoot })

test('snapshot is read-only and never promotes functional rows', async () => {
  const f = fixture(), result = await observe(f)
  assert.equal(result.preflight.status, 'pass')
  assert.equal(result.preflight.snapshot.publicEligible, 1)
  assert.equal(result.preflight.snapshot.standardMuseEligible, 0)
  assert.deepEqual(f.calls, [['attachment', 'list']])
  assert.ok(result.results.length >= 10 && result.results.every(r => r.status === 'blocked'))
  assert.ok(!JSON.stringify(result).includes('attachment"'))
})

test('missing witness, exceptions, invalid and duplicate routes are blocked', async () => {
  assert.equal((await observeWindowsFunctionalPreflight()).preflight.status, 'blocked')
  const f = fixture()
  f.api.getWorkspacePrivacyPolicy = async () => { throw Error('unavailable') }
  assert.equal((await observe(f)).preflight.status, 'blocked')
  f.api.getWorkspacePrivacyPolicy = async () => ({ strictAvailable: false, windowsDirect: [{}, {}] })
  assert.equal((await observe(f)).preflight.status, 'blocked')
  const row = { provider: 'muse', connectionSlug: 'x', model: 'm', availability: 'limited', providerHistory: true, outsideWorkspace: true, canCreatePublic: true, canCreateStandard: true }
  f.api.getWorkspacePrivacyPolicy = async () => ({ strictAvailable: false, windowsDirect: [row, row] })
  assert.equal((await observe(f)).preflight.status, 'blocked')
})

test('attachment, selected workspace, and exact root changes block the snapshot', async () => {
  const f = fixture(), policy = f.api.getWorkspacePrivacyPolicy
  f.api.getWorkspacePrivacyPolicy = async () => { const p = await policy(); f.setToken('changed'); return p }
  assert.equal((await observe(f)).preflight.status, 'blocked')
  f.setToken('attachment'); f.api.getWorkspacePrivacyPolicy = policy; f.setSelected('other')
  assert.equal((await observe(f)).preflight.status, 'blocked')
  f.setSelected(workspaceId); f.api.getWorkspaces = async () => [{ id: workspaceId, rootPath: 'C:\\other', remoteServer: null }]
  assert.equal((await observe(f)).preflight.status, 'blocked')
})

test('fabricated malformed CDP result and missing capabilities do not pass', async () => {
  assert.equal((await observeWindowsFunctionalPreflight({ cdp: { call: async () => ({ approved: { codex: true, muse: true, antigravity: true }, totalRoutes: 0, publicEligible: 1, standardMuseEligible: 0, strictAvailable: false }) }, workspaceId, workspaceRoot })).preflight.status, 'blocked')
  const f = fixture(); delete f.api.windowsDirectTrust
  assert.equal((await observe(f)).preflight.status, 'blocked')
  assert.ok(blockedFunctionalResults().every(r => r.status === 'blocked'))
})

test('unexpected trust and inconsistent policy routes are rejected', async () => {
  const f = fixture()
  f.api.windowsDirectTrust = async () => [{ provider: 'codex' }, { provider: 'muse', surprise: true }, { provider: 'antigravity' }]
  assert.equal((await observe(f)).preflight.status, 'blocked')
  f.api.windowsDirectTrust = async () => ['codex', 'muse', 'antigravity'].map(provider => ({ provider }))
  const row = { provider: 'codex', connectionSlug: 'x', model: 'm', availability: 'limited', providerHistory: true, outsideWorkspace: true, canCreatePublic: true, canCreateStandard: true, acknowledged: true }
  f.api.getWorkspacePrivacyPolicy = async () => ({ strictAvailable: false, windowsDirect: [row] })
  assert.equal((await observe(f)).preflight.status, 'blocked')
  row.provider = 'muse'; row.acknowledged = false
  assert.equal((await observe(f)).preflight.status, 'blocked')
  row.acknowledged = true; row.availability = 'unsupported'
  assert.equal((await observe(f)).preflight.status, 'blocked')
})

test('workspace values remain by-value arguments and never enter the function source', async () => {
  const hostile = 'workspace\'); globalThis.executed = true; (\''
  const params = candidateCallParams('object', 'file:///renderer/index.html', candidateWindowsFunctionalPreflight, [hostile, workspaceRoot])
  assert.ok(!params.functionDeclaration.includes(hostile))
  assert.equal(params.arguments[1].value, hostile)
  assert.equal(params.arguments[2].value, workspaceRoot)
  const f = fixture()
  const result = await observeWindowsFunctionalPreflight({ cdp: f.cdp, workspaceId: hostile, workspaceRoot })
  assert.equal(result.preflight.status, 'blocked')
  assert.ok(result.results.every(row => row.status === 'blocked'))
})
