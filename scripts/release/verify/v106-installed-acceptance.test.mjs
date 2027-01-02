import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { applyProbeRows, baselineCriteria, candidateCriteria, checkLocal, collectCandidateProbes, disclosureExpectations, exitCode, main, makeResults, parseArgs, probeDisclosureRows } from './v106-installed-acceptance.mjs'
import { candidateLocalAttachment, candidateSessionEvidence } from './v106-installed-acceptance-cdp.mjs'

test('baseline reports each unavailable candidate assertion as blocked', () => {
  const results = makeResults()
  assert.equal(results[0].status, 'pass')
  assert.equal(new Set(candidateCriteria).size, candidateCriteria.length)
  assert.deepEqual(results.slice(0, 2).map(result => result.id), baselineCriteria)
  assert.deepEqual(results.slice(2).map(result => result.id), candidateCriteria)
  assert.ok(results.slice(2).every(result => result.status === 'blocked' && result.evidence))
  assert.equal(exitCode('baseline', results), 0)
  assert.equal(exitCode('candidate', results), 1)
})

test('missing, duplicated, malformed, blocked and failed evidence cannot pass candidate', () => {
  const passed = makeResults().map(result => ({ ...result, status: 'pass' }))
  assert.equal(exitCode('candidate', passed), 0)
  assert.equal(exitCode('candidate', passed.slice(1)), 1)
  assert.equal(exitCode('candidate', [...passed.slice(0, -1), passed[0]]), 1)
  assert.equal(exitCode('candidate', [...passed.slice(0, -1), { ...passed.at(-1), status: 'unknown' }]), 1)
  assert.equal(exitCode('candidate', [...passed.slice(0, -1), { ...passed.at(-1), evidence: '' }]), 1)
  assert.equal(exitCode('baseline', makeResults('local attachment failed')), 1)
  for (const id of baselineCriteria) {
    assert.equal(exitCode('baseline', makeResults().map(result => result.id === id ? { ...result, status: 'blocked' } : result)), 1)
  }
  assert.equal(exitCode('candidate', makeResults('local attachment failed')), 1)
})

test('partial disclosures are observed individually and missing candidate disclosures fail', () => {
  const observation = { 'private.cli-file-disclosure': true, 'private.unencrypted-session-disclosure': false }
  const baseline = makeResults(undefined, observation, 'baseline')
  const candidate = makeResults(undefined, observation, 'candidate')
  assert.equal(baseline.find(r => r.id === 'private.cli-file-disclosure').status, 'pass')
  assert.equal(baseline.find(r => r.id === 'private.unencrypted-session-disclosure').status, 'blocked')
  assert.equal(candidate.find(r => r.id === 'private.unencrypted-session-disclosure').status, 'fail')
  assert.equal(exitCode('baseline', baseline), 0)
  assert.equal(exitCode('candidate', candidate), 1)
})

test('disclosure observations cannot satisfy unrelated criteria or inherited keys', () => {
  const observation = Object.fromEntries(candidateCriteria.map(id => [id, true]))
  const results = makeResults(undefined, observation, 'candidate')
  for (const id of candidateCriteria) {
    const status = results.find(result => result.id === id).status
    assert.equal(status, id === 'private.cli-file-disclosure' || id === 'private.unencrypted-session-disclosure' ? 'pass' : 'blocked', id)
  }
  const inherited = Object.create({ 'private.cli-file-disclosure': true, 'private.unencrypted-session-disclosure': true })
  const missing = makeResults(undefined, inherited, 'candidate')
  assert.equal(missing.find(r => r.id === 'private.cli-file-disclosure').status, 'fail')
  assert.equal(missing.find(r => r.id === 'private.unencrypted-session-disclosure').status, 'fail')
  const malformed = makeResults(undefined, { 'private.cli-file-disclosure': 'true', 'private.unencrypted-session-disclosure': null }, 'candidate')
  assert.equal(malformed.find(r => r.id === 'private.cli-file-disclosure').status, 'fail')
  assert.equal(malformed.find(r => r.id === 'private.unencrypted-session-disclosure').status, 'fail')
})

test('local API checks canonical workspace, session notes, and remote state before and after', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'v106-harness-'))
  try {
    const root = path.join(home, 'workspace')
    await mkdir(root)
    const workspaceId = 'workspace "quoted"'
    const sessionId = "session 'quoted' \\ café"
    const seed = { marker: 'marker', workspace: { id: workspaceId, rootPath: root }, session: { id: sessionId, workspaceId, name: 'Session marker' } }
    const seedFile = path.join(home, 'seed.json')
    await writeFile(seedFile, JSON.stringify(seed))
    const run = async ({ wrongRoot = false, remoteAt = 0, badNotes = false, failRead = false, failDisclosure = false, mode = 'baseline', revisionChanges = false } = {}) => {
      let reads = 0
      const call = async (command, ...args) => {
        switch (command) {
          case 'local-attachment':
            assert.deepEqual(args, [workspaceId])
            reads++
            return {
              workspaces: [{ id: workspaceId, rootPath: wrongRoot ? home : root, ...(reads === remoteAt ? { remoteServer: {} } : {}) }],
              selected: revisionChanges ? undefined : { workspaceId, remoteServer: null },
              revision: 'initial',
            }
          case 'session-evidence':
            assert.deepEqual(args, [sessionId])
            if (failRead) throw new Error('read failed')
            return { metadata: { ...seed.session }, notes: badNotes ? 'wrong' : 'notes marker' }
          case 'eval':
            assert.equal(args.length, 1)
            assert.ok(args[0].includes("openUrl('muskeghub://settings/privacy')"))
            assert.ok(!args[0].includes(workspaceId) && !args[0].includes(sessionId))
            if (failDisclosure) throw new Error('disclosure probe failed')
            return { 'private.cli-file-disclosure': false, 'private.unencrypted-session-disclosure': false }
          default: assert.fail(`Unexpected CDP command ${command}`)
        }
      }
      try { return await checkLocal(9222, home, seedFile, call, mode) } finally { assert.equal(reads, wrongRoot || remoteAt === 1 || revisionChanges ? 1 : 2) }
    }
    await run()
    const unavailable = await run({ failDisclosure: true })
    const results = makeResults(undefined, unavailable, 'candidate')
    assert.ok(results.slice(0, 2).every(result => result.status === 'pass'))
    assert.equal(results.find(result => result.id === 'private.cli-file-disclosure').status, 'fail')
    assert.equal(results.find(result => result.id === 'private.unencrypted-session-disclosure').status, 'fail')
    assert.equal(exitCode('candidate', results), 1)
    assert.equal(exitCode('baseline', makeResults(undefined, unavailable, 'baseline')), 0)
    await assert.rejects(run({ failDisclosure: true, remoteAt: 2 }), /local workspace/)
    await assert.rejects(run({ wrongRoot: true }), /root differs/)
    await assert.rejects(run({ remoteAt: 1 }), /local workspace/)
    await assert.rejects(run({ remoteAt: 2 }), /local workspace/)
    await assert.rejects(run({ badNotes: true }), /session metadata or notes/)
    await assert.rejects(run({ failRead: true }), /read failed/)
    await run({ mode: 'candidate' })
    await assert.rejects(run({ mode: 'candidate', remoteAt: 2 }), /local workspace/)
    await assert.rejects(run({ mode: 'candidate', revisionChanges: true }), /local workspace/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('requires explicit unique options and a valid port', () => {
  const args = ['--mode', 'baseline', '--cdp-port', '9222', '--home', 'home', '--seed', 'seed', '--receipt', 'receipt']
  assert.equal(parseArgs(args).mode, 'baseline')
  assert.throws(() => parseArgs(args.slice(0, -2)))
  assert.throws(() => parseArgs([...args.slice(0, -2), '--seed', 'other']))
  assert.throws(() => parseArgs(args.map(value => value === '9222' ? '80' : value)))
  assert.throws(() => parseArgs(args.map(value => value === '9222' ? '1e4' : value)))
  assert.throws(() => parseArgs(args.map(value => value === 'baseline' ? 'automatic' : value)))
})

test('candidate reads a stable local attachment without switching workspaces', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'v106-candidate-local-'))
  try {
    const root = path.join(home, 'workspace')
    await mkdir(root)
    const seed = { marker: 'marker', workspace: { id: 'ws', rootPath: root }, session: { id: 'session', workspaceId: 'ws', name: 'Session marker' } }
    const seedFile = path.join(home, 'seed.json')
    await writeFile(seedFile, JSON.stringify(seed))
    const run = async ({ revisionAt = 0, remoteAt = 0, badMode = false, wrongWorkspace = false, wrongWindow = false, duplicate = false, badRoot = false, badNotes = false, disconnectedAt = 0 } = {}) => {
      let stateReads = 0, workspaceReads = 0, switches = 0
      const api = {
        async getTransportConnectionState() {
          stateReads++
          return { status: stateReads === disconnectedAt ? 'disconnected' : 'connected', mode: badMode ? 'remote' : 'local', nativeSetupWorkspaceId: wrongWorkspace ? 'other' : 'ws', nativeSetupAttachment: revisionAt && stateReads >= revisionAt ? 'revision-2' : 'revision-1' }
        },
        async getWorkspaces() { workspaceReads++; const row = { id: 'ws', rootPath: badRoot ? home : root, ...(workspaceReads === remoteAt ? { remoteServer: {} } : {}) }; return duplicate ? [row, row] : [row] },
        async getWindowWorkspace() { return wrongWorkspace || wrongWindow ? 'other' : 'ws' },
        async switchWorkspace() { switches++; throw new Error('unexpected switch') },
        async getSessionMetadata() { return { ...seed.session } },
        async getSessionNotes() { return badNotes ? 'wrong' : 'notes marker' },
      }
      const call = (command, id) => vm.runInNewContext(`(${(command === 'local-attachment' ? candidateLocalAttachment : candidateSessionEvidence).toString()})(id)`, { window: { electronAPI: api }, id })
      try { await checkLocal(9222, home, seedFile, call, 'candidate') }
      finally { assert.equal(switches, 0) }
      return { stateReads, workspaceReads }
    }
    assert.deepEqual(await run(), { stateReads: 4, workspaceReads: 2 })
    await assert.rejects(run({ revisionAt: 2 }), /local workspace/)
    await assert.rejects(run({ revisionAt: 3 }), /attachment revision changed/i)
    await assert.rejects(run({ remoteAt: 2 }), /local workspace/)
    await assert.rejects(run({ badMode: true }), /local workspace/)
    await assert.rejects(run({ wrongWorkspace: true }), /local workspace/)
    await assert.rejects(run({ wrongWindow: true }), /local workspace/)
    await assert.rejects(run({ duplicate: true }), /local workspace/)
    await assert.rejects(run({ badRoot: true }), /root differs/)
    await assert.rejects(run({ badNotes: true }), /session metadata or notes/)
    await assert.rejects(run({ disconnectedAt: 4 }), /local workspace/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})


test('probe rows need unique criterion-scoped provenance and strict refusal control', () => {
  const base = makeResults()
  const id = 'private.strict-refusal-no-dispatch'
  const make = observation => ({ id, status: 'pass', evidence: 'observed', path: 'renderer.policy', observation })
  const get = rows => applyProbeRows(base, rows, candidateCriteria).find(row => row.id === id).status
  assert.equal(get([make({ criterion: id, control: 'working', refusal: 'private-policy', dispatchCount: 0 })]), 'pass')
  assert.equal(get([make({ criterion: id, control: 'missing', refusal: 'private-policy', dispatchCount: 0 })]), 'blocked')
  assert.equal(get([make({ criterion: id, control: 'working', refusal: 'gate', dispatchCount: 0 })]), 'blocked')
  assert.equal(get([make({ criterion: id, control: 'working', refusal: 'private-policy', dispatchCount: 1 })]), 'blocked')
  assert.equal(get([make({ criterion: 'other', control: 'working', refusal: 'private-policy', dispatchCount: 0 })]), 'blocked')
  assert.equal(get([make({ criterion: id }), make({ criterion: id })]), 'blocked')
  assert.equal(get([{ ...make({ criterion: id }), path: '' }]), 'blocked')
  const other = applyProbeRows(base, [{ id: 'provider.codex.execute', status: 'pass', evidence: 'x', path: 'a', observation: { criterion: 'provider.codex.execute' } }], ['private.move'])
  assert.equal(other.find(row => row.id === 'provider.codex.execute').status, 'blocked')
})


test('candidate without runner ownership writes only blocked rows and fails', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'v106-no-witness-'))
  try {
    const receipt = path.join(dir, 'receipt.json')
    const code = await main(['--mode', 'candidate', '--cdp-port', '9222', '--home', dir, '--seed', path.join(dir, 'absent'), '--receipt', receipt])
    const parsed = JSON.parse(await readFile(receipt, 'utf8'))
    assert.equal(code, 1)
    assert.equal(parsed.results.length, baselineCriteria.length + candidateCriteria.length)
    assert.ok(parsed.results.every(row => row.status === 'blocked'))
  } finally { await rm(dir, { recursive: true, force: true }) }
})


test('candidate entry invokes real provider adapter with seeded workspace and retains blocked rows', async () => {
  let seen = ''
  const cdp = {
    async evaluate(expression) { if (expression.includes('listLlmConnections')) { seen = expression; return { counts: { codex: 1, muse: 0, antigravity: 0 }, direct: null } } return null },
    async send() { throw new Error('unexpected input') },
  }
  const observed = await collectCandidateProbes(makeResults(), { cdp, seed: { workspace: { id: 'seeded-ws' } }, home: '/nonexistent' })
  assert.match(seen, /seeded-ws/)
  assert.deepEqual(observed.providerInventory.counts, { codex: 1, muse: 0, antigravity: 0 })
  for (const id of candidateCriteria.filter(id => id.startsWith('provider.'))) {
    const result = observed.results.find(row => row.id === id)
    assert.equal(result.status, 'blocked')
    assert.notEqual(result.evidence, 'Installed candidate assertion and supported observation seam not yet implemented.')
  }
  assert.equal(exitCode('candidate', observed.results), 1)
})

test('provider inventory failure remains supplemental and never promotes criteria', async () => {
  const observed = await collectCandidateProbes(makeResults(), { cdp: { evaluate: async () => ({ counts: { codex: 1, muse: -1, antigravity: 0 }, direct: null }), send: async () => {} }, seed: { workspace: { id: 'ws' } }, home: '/nonexistent' })
  assert.equal(observed.providerInventory.status, 'blocked')
  assert.ok(observed.results.filter(row => row.id.startsWith('provider.')).every(row => row.status === 'blocked'))
})


test('candidate invokes Privacy preflight and provider inventory independently', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'v106-integrate-probes-'))
  try {
    const root = path.join(home, 'workspace')
    await mkdir(root)
    const calls = []
    const cdp = {
      async evaluate(expression) {
        calls.push(expression)
        if (expression.includes('listLlmConnections')) return { counts: { codex: 0, muse: 0, antigravity: 0 }, direct: null }
        return null // Privacy preflight unavailable; must not attempt mutation.
      },
      async send() { throw new Error('unexpected input') },
    }
    const seed = { workspace: { id: 'ws', rootPath: root }, session: { id: 's1', workspaceId: 'ws', name: 'Session' }, marker: 'verify-00000000-0000-0000-0000-000000000000' }
    const observed = await collectCandidateProbes(makeResults(), { cdp, seed, home })
    assert.ok(calls.some(expression => expression.includes('getWorkspacePrivacyPolicy')))
    assert.ok(calls.some(expression => expression.includes('listLlmConnections')))
    assert.ok(observed.results.filter(row => row.id.startsWith('private.')).every(row => row.status === 'blocked'))
    assert.equal(observed.providerInventory.status, 'pass')
  } finally { await rm(home, { recursive: true, force: true }) }
})


test('Privacy disclosures require the real internal route, unique labeled rows, visibility and exact text', async () => {
  const ids = Object.keys(disclosureExpectations)
  const run = async ({ hidden = false, wrong = false, duplicate = false, noRoute = false, covered = false } = {}) => {
    let url, active
    const element = text => ({
      textContent: text,
      scrollIntoView() { active = this },
      getBoundingClientRect() { return { left: 5, right: 105, top: 5, bottom: 35, width: 100, height: 30 } },
      contains(item) { return item === this },
    })
    const rows = ids.map((id, index) => {
      const expected = disclosureExpectations[id]
      const label = element(expected.label)
      const desc = element(wrong && index === 0 ? 'different disclosure' : expected.description)
      if (hidden && index === 0) desc.hidden = true
      return { firstElementChild: { children: [label, desc] } }
    })
    if (duplicate) rows.push(rows[0])
    const section = { querySelectorAll: selector => selector === 'h3' ? [element('Private data on the workspace host')] : selector === '[data-layout="settings-row"]' ? rows : [] }
    const document = {
      querySelectorAll(selector) { return selector === 'h2' ? noRoute ? [] : [element('Privacy')] : selector === 'section' ? [section] : [] },
      elementFromPoint() { return covered ? {} : active },
    }
    const context = { document, window: { electronAPI: { openInternalDeepLink: async value => { url = value } } }, setTimeout: fn => fn(), getComputedStyle: el => ({ display: el.hidden ? 'none' : 'block', visibility: 'visible', opacity: '1' }), innerWidth: 800, innerHeight: 600 }
    const result = await probeDisclosureRows({ evaluate: expression => vm.runInNewContext(expression, context) }, 'ws')
    return { result, url }
  }
  const good = await run()
  assert.equal(good.url, 'muskeghub://settings/privacy')
  assert.ok(good.result.every(row => row.status === 'pass' && row.observation.criterion === row.id))
  assert.equal((await run({ hidden: true })).result[0].status, 'blocked')
  assert.equal((await run({ covered: true })).result[0].status, 'blocked')
  assert.equal((await run({ duplicate: true })).result[0].status, 'blocked')
  assert.equal((await run({ wrong: true })).result[0].status, 'fail')
  assert.ok((await run({ noRoute: true })).result.every(row => row.status === 'blocked'))
})


test('English disclosure expectations match the product source used by the local harness', async () => {
  const english = JSON.parse(await readFile(new URL('../../../packages/shared/src/i18n/locales/en.json', import.meta.url), 'utf8'))
  assert.equal(disclosureExpectations['private.cli-file-disclosure'].label, english['settings.privacy.accessLabel'])
  assert.equal(disclosureExpectations['private.cli-file-disclosure'].description, english['settings.privacy.accessDescription'])
  assert.equal(disclosureExpectations['private.unencrypted-session-disclosure'].label, english['settings.privacy.storageLabel'])
  assert.equal(disclosureExpectations['private.unencrypted-session-disclosure'].description, english['settings.privacy.storageDescription'])
})


test('disclosure visibility is not read after navigation witness refusal', async () => {
  let evaluations = 0
  const rows = await probeDisclosureRows({ async evaluate() { evaluations++; throw new Error('unexpected Privacy target or query') } }, 'ws')
  assert.equal(evaluations, 1)
  assert.ok(rows.every(row => row.status === 'blocked'))
})
