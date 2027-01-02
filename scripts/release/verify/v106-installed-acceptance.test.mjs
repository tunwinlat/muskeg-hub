import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { baselineCriteria, candidateCriteria, checkLocal, exitCode, makeResults, parseArgs } from './v106-installed-acceptance.mjs'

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
    const run = async ({ wrongRoot = false, remoteAt = 0, badNotes = false, failRead = false, failDisclosure = false } = {}) => {
      let reads = 0
      const call = async (command, ...args) => {
        switch (command) {
          case 'local-attachment':
            assert.deepEqual(args, [workspaceId])
            reads++
            return {
              workspaces: [{ id: workspaceId, rootPath: wrongRoot ? home : root, ...(reads === remoteAt ? { remoteServer: {} } : {}) }],
              selected: { workspaceId, remoteServer: null },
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
          default:
            assert.fail(`Unexpected CDP command ${command}`)
        }
      }
      try { return await checkLocal(9222, home, seedFile, call) } finally { assert.equal(reads, wrongRoot || remoteAt === 1 ? 1 : 2) }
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
