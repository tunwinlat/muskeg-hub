import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runInNewContext } from 'node:vm'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { blockedPrivacyResults, createAcknowledgmentObserver, expectedWarning, observeWarningInputs, probePrivacy } from './v106-installed-acceptance-privacy.mjs'

// Protocol doubles test the probe's sequencing and fail-closed classification;
// they are not installed app evidence.
function fixture({ wrongText = false, implicitAck = false, missing = false, unknownAck = false, noFocus = false } = {}) {
  let open = false, focused = false, ack = false, touchEnabled = false
  const calls = []
  const cdp = {
    async send(method, params) {
      calls.push([method, params])
      if (method === 'Emulation.setTouchEmulationEnabled') touchEnabled = params.enabled
      if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key === 'Escape') { open = false; focused = false }
      if (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown' && params.key === 'Tab') { open = true; focused = !noFocus }
      if (method === 'Input.dispatchMouseEvent') { open = params.x !== 0; if (open && implicitAck) ack = true }
      if (method === 'Input.dispatchTouchEvent' && params.type === 'touchStart') open = true
    },
    async evaluate(expression) {
      if (expression.includes('const s=await window.electronAPI.getTransportConnectionState()')) return 'attachment'
      if (expression.includes('getWorkspacePrivacyPolicy')) return unknownAck ? null : ack
      if (expression.startsWith('document.activeElement')) { focused = false; return true }
      if (missing) return null
      return { x: 10, y: 10, target: true, open, text: wrongText ? 'wrong warning' : expectedWarning(true, true), focused }
    },
  }
  return { cdp, calls, isTouchEnabled: () => touchEnabled }
}
const run = f => observeWarningInputs({ ...f, workspaceId: 'workspace', connectionSlug: 'provider', providerName: 'Example', providerHistory: true, outsideWorkspace: true })

test('all 11 candidate rows default to blocked', () => {
  const rows = blockedPrivacyResults()
  assert.equal(Object.keys(rows).length, 11)
  assert.ok(Object.values(rows).every(row => row.status === 'blocked'))
})
test('each input starts closed and checks the bound warning and authoritative state', async () => {
  const f = fixture(), rows = await run(f)
  assert.deepEqual(Object.values(rows).map(row => row.status), ['pass', 'pass', 'pass'])
  assert.equal(f.isTouchEnabled(), false)
  assert.equal(f.calls.filter(([method, p]) => method === 'Input.dispatchKeyEvent' && p.key === 'Escape' && p.type === 'keyDown').length, 4)
})
test('wrong warning content fails and missing controls block', async () => {
  assert.ok(Object.values(await run(fixture({ wrongText: true }))).every(row => row.status === 'fail'))
  assert.ok(Object.values(await run(fixture({ missing: true }))).every(row => row.status === 'blocked'))
})
test('implicit consent fails the observed row and cannot pass later modes', async () => {
  const rows = await run(fixture({ implicitAck: true }))
  assert.equal(rows['private.warning.pointer'].status, 'fail')
  assert.equal(rows['private.warning.keyboard'].status, 'blocked')
  assert.equal(rows['private.warning.touch'].status, 'blocked')
})
test('unknown acknowledgment cannot produce a pass', async () => {
  assert.ok(Object.values(await run(fixture({ unknownAck: true }))).every(row => row.status === 'blocked'))
})
test('a visible tooltip cannot pass keyboard discovery without focus on its warning control', async () => {
  const rows = await run(fixture({ noFocus: true }))
  assert.equal(rows['private.warning.keyboard'].status, 'fail')
})
test('authoritative observer refuses replacement attachments and ambiguous providers', async () => {
  let attachment = 'attachment-one'
  let providers = [{ connectionSlug: 'provider', name: 'Example', providerHistory: true, outsideWorkspace: true, availability: 'limited', acknowledged: false }]
  const api = {
    getTransportConnectionState: async () => ({ status: 'connected', nativeSetupWorkspaceId: 'workspace', nativeSetupAttachment: attachment }),
    getWorkspacePrivacyPolicy: async () => ({ providers }),
  }
  const cdp = { evaluate: expression => runInNewContext(expression, { window: { electronAPI: api } }) }
  const observe = await createAcknowledgmentObserver(cdp, 'workspace', 'provider', 'Example', true, true)
  assert.equal(await observe(), false)
  providers = [...providers, providers[0]]
  assert.equal(await observe(), null)
  providers = [providers[0]]
  attachment = 'attachment-two'
  assert.equal(await observe(), null)
})

async function legacyFixture(t, options = {}) {
  const home = await mkdtemp(path.join(tmpdir(), 'privacy-probe-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = path.join(home, 'workspace'), dir = path.join(root, 'sessions', 'session')
  await mkdir(dir, { recursive: true })
  const marker = 'verify-12345678-1234-1234-1234-123456789abc'
  const seed = { marker, workspace: { id: 'workspace', rootPath: root }, session: { id: 'session', workspaceId: 'workspace', name: 'Seed' } }
  let enabled = false, unlocked = false, isPrivate = false, attachment = 'attachment', locks = 0
  const api = {
    getTransportConnectionState: async () => ({ status: 'connected', nativeSetupWorkspaceId: 'workspace', nativeSetupAttachment: attachment }),
    getWorkspaces: async () => [{ id: 'workspace', rootPath: root, remoteServer: null }],
    getWorkspaceSettings: async () => ({ privateSessionsEnabled: enabled }),
    getWorkspacePrivacyPolicy: async () => ({ admissionAvailable: options.gate ?? false }),
    getSessionMetadata: async () => ({ id: 'session', workspaceId: 'workspace', name: 'Seed', isPrivate: isPrivate || undefined }),
    getSessionNotes: async () => { if (isPrivate && !unlocked && !options.allowLocked) throw Error('PRIVATE_LOCKED'); return `notes ${marker}` },
    enablePrivateSessions: async (_w, pin) => { if (pin.length !== 6) return { ok: false, code: 'invalid_format' }; enabled = true; return { ok: true } },
    unlockPrivateSessions: async (_w, pin) => { if (pin !== '314159') return { ok: false, code: 'wrong_pin' }; unlocked = true; return { ok: true } },
    lockPrivateSessions: async () => { unlocked = false; locks++ },
    sessionCommand: async () => {
      isPrivate = true
      await writeFile(path.join(dir, 'session.jsonl'), JSON.stringify({ id: 'session', name: 'Seed', isPrivate: !options.badDisk }))
      if (options.replaceAttachment) attachment = 'replacement'
    },
  }
  const evaluate = expression => runInNewContext(expression, { window: { electronAPI: api } })
  return { context: { cdp: { send: async () => {}, evaluate }, evaluate, home, seed }, state: () => ({ enabled, unlocked, locks }) }
}
const byId = rows => Object.fromEntries(rows.map(row => [row.id, row]))

test('Legacy move and PIN lifecycle require persisted canonical metadata and finish locked', async t => {
  const f = await legacyFixture(t), rows = byId(await probePrivacy(f.context))
  assert.equal(rows['private.legacy-default'].status, 'pass')
  assert.equal(rows['private.pin-restrictions'].status, 'pass')
  for (const id of ['private.move', 'private.mixed-policies', 'private.acknowledgement', 'private.strict-refusal-no-dispatch']) assert.equal(rows[id].status, 'blocked')
  assert.equal(f.state().unlocked, false)
  assert.ok(f.state().locks >= 2)
})
test('available policy admission stops Legacy mutation', async t => {
  const f = await legacyFixture(t, { gate: true }), rows = byId(await probePrivacy(f.context))
  assert.equal(rows['private.legacy-default'].status, 'blocked')
  assert.equal(f.state().enabled, false)
})
test('locked read, changed attachment, and absent persisted metadata never pass Legacy', async t => {
  for (const options of [{ allowLocked: true }, { replaceAttachment: true }, { badDisk: true }]) {
    const f = await legacyFixture(t, options), rows = byId(await probePrivacy(f.context))
    assert.equal(rows['private.legacy-default'].status, 'fail')
    if (!options.badDisk) assert.equal(rows['private.pin-restrictions'].status, 'fail')
  }
})
