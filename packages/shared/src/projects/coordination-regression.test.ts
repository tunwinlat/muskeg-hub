import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CoordinationRunStore, type CoordinationHost } from './coordination-run-store'
import { CoordinationRecords } from './coordination-records'
import type { CoordinationTask } from './coordination-contract'
import { isErrorCode } from '../protocol/types'

function fixture(adapter?: ConstructorParameters<typeof CoordinationRunStore>[2]) {
  const dir = mkdtempSync(join(tmpdir(), 'coordination-'))
  const edges = new Map([['B', { id: 'ab', binding: 'provider-1/safe', idle: true }], ['C', { id: 'ac', binding: 'provider-1/safe', idle: true }]])
  const host: CoordinationHost = {
    projectAvailable: id => ['A', 'B', 'C'].includes(id),
    edge: (a, b) => a === 'A' ? edges.get(b) ?? null : b === 'A' ? edges.get(a) ?? null : null,
  }
  const runs = new CoordinationRunStore(dir, host, adapter)
  for (const peer of ['B', 'C']) for (const [fromProjectId, toProjectId] of [['A', peer], [peer, 'A']] as [string, string][])
    runs.setPolicy({ fromProjectId, toProjectId, automation: true, contract: true })
  const input = {
    requestId: 'request', hubProjectId: 'A',
    briefs: runs.runApprovals('A').map(peer => ({ ...peer, text: `brief ${peer.projectId}` })),
  }
  return { dir, edges, host, runs, input, records: new CoordinationRecords(dir, runs, host) }
}

test('manual receipts survive restart, remain scoped and allow completion after deadline', () => {
  const f = fixture()
  let now = 1000000
  let store = new CoordinationRunStore(f.dir, f.host, undefined, () => now)
  const run = store.start(f.input)
  const other = store.start({ ...f.input, requestId: 'other' })
  store.tick()
  const approval = store.runs('B').find(item => item.id === run.id)!.manualReplyApproval!
  const reply = { requestId: 'b-reply', approval, text: 'manual B' }
  expect(() => store.submitReply('B', other.id, reply)).toThrow('COORDINATION_CONFLICT')
  store.submitReply('B', run.id, reply)
  store = new CoordinationRunStore(f.dir, f.host, undefined, () => now)
  expect(store.runs('B').find(item => item.id === run.id)!.attempts).toBe(0)
  expect(store.runs('B').find(item => item.id === run.id)!.activity[0]!.detail).toBeUndefined()
  const cApproval = store.runs('C').find(item => item.id === run.id)!.manualReplyApproval!
  store.submitReply('C', run.id, { requestId: 'b-reply', approval: cApproval, text: 'manual C' })
  now = run.deadline + 1
  expect(store.runs('A').find(item => item.id === run.id)!.canComplete).toBe(true)
  f.edges.get('B')!.binding = 'changed'
  expect(() => store.complete('A', run.id)).toThrow('COORDINATION_CONFLICT')
  expect(() => store.submitReply('B', run.id, reply)).toThrow('COORDINATION_UNAVAILABLE')
  f.edges.get('B')!.binding = 'provider-1/safe'
  store.complete('A', run.id)
  store.submitReply('B', run.id, reply)
  expect(store.runs('A').find(item => item.id === run.id)!.status).toBe('completed')
  f.edges.delete('B')
  expect(() => store.complete('A', run.id)).toThrow('COORDINATION_CONFLICT')
  expect(store.runs('A').find(item => item.id === run.id)!.status).toBe('completed')
  const path = join(f.dir, 'project-coordination.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  state.runs[0].peers[0].manual.submittedAt = 'bad'
  writeFileSync(path, JSON.stringify(state))
  expect(() => new CoordinationRunStore(f.dir, f.host)).toThrow('COORDINATION_UNAVAILABLE')
})

test('manual replies reject expiry and exact retry survives stop', () => {
  const f = fixture()
  let now = 1000000
  const store = new CoordinationRunStore(f.dir, f.host, undefined, () => now)
  const run = store.start(f.input)
  store.tick()
  const reply = { requestId: 'one', approval: store.runs('B')[0]!.manualReplyApproval!, text: 'reply' }
  store.submitReply('B', run.id, reply)
  const cApproval = store.runs('C')[0]!.manualReplyApproval!
  now = run.deadline
  expect(() => store.submitReply('C', run.id, { requestId: 'two', approval: cApproval, text: 'late' })).toThrow('COORDINATION_CONFLICT')
  store.stop('A', run.id)
  store.submitReply('B', run.id, reply)
  expect(() => store.submitReply('B', run.id, { ...reply, text: 'different' })).toThrow('COORDINATION_CONFLICT')
})

test('deduplication and peer views preserve distinct briefs', () => {
  const { runs, input } = fixture()
  const run = runs.start(input)
  expect(runs.start(input).id).toBe(run.id)
  expect(() => runs.start({ ...input, briefs: [{ ...input.briefs[0]!, text: 'changed' }] })).toThrow('COORDINATION_CONFLICT')
  expect(runs.runs('B')[0]!.briefs).toEqual([{ projectId: 'B', text: 'brief B' }])
  expect(runs.runs('C')[0]!.briefs).toEqual([{ projectId: 'C', text: 'brief C' }])
  expect(runs.policies('B').some(p => p.fromProjectId === 'C' || p.toProjectId === 'C')).toBe(false)
}, 20000)

test('retained run capacity preserves retries and frees expired stopped runs', () => {
  const f = fixture()
  let now = 1_000_000
  const store = new CoordinationRunStore(f.dir, f.host, undefined, () => now)
  const first = store.start(f.input)
  store.stop('A', first.id)
  for (let i = 1; i < 30; i++) store.start({ ...f.input, requestId: `run-${i}` })
  const next = { ...f.input, requestId: 'run-30' }
  expect(isErrorCode('COORDINATION_RUN_CAPACITY')).toBe(true)
  expect(() => store.start(next)).toThrow(/^COORDINATION_RUN_CAPACITY$/)
  expect(store.start(f.input).id).toBe(first.id)
  now += 7 * 24 * 60 * 60 * 1000 - 1
  expect(() => store.start(next)).toThrow(/^COORDINATION_RUN_CAPACITY$/)
  now++
  expect(store.start(next).id).not.toBe(first.id)
  expect(store.runs('A')).toHaveLength(30)
})

test('each dispatch receives only its own brief and results stay scoped', async () => {
  const seen: Array<[string, string]> = []
  const f = fixture({ reply: async ({ projectId, brief, beforeDispatch }) => {
    beforeDispatch?.()
    seen.push([projectId, brief])
    return `reply ${projectId}`
  } })
  f.runs.start(f.input)
  f.runs.tick()
  await Bun.sleep(5)
  f.runs.tick()
  await Bun.sleep(5)
  expect(seen).toEqual([['B', 'brief B'], ['C', 'brief C']])
  expect(f.runs.runs('B')[0]!.results).toEqual([{ projectId: 'B', text: 'reply B' }])
  expect(f.runs.runs('C')[0]!.results).toEqual([{ projectId: 'C', text: 'reply C' }])
})

test('busy, durable claim, restart and stop do not dispatch twice', async () => {
  const calls: string[] = []
  let signal!: AbortSignal
  let finish!: (s: string) => void
  const f = fixture({ reply: ({ projectId, signal: s }) => { calls.push(projectId); signal = s; return new Promise(resolve => { finish = resolve }) } })
  f.edges.get('B')!.idle = false
  f.edges.get('C')!.idle = false
  const run = f.runs.start(f.input)
  f.runs.tick()
  expect(calls).toEqual([])
  f.edges.get('B')!.idle = true
  f.runs.tick()
  f.runs.tick()
  expect(calls).toEqual(['B'])
  const restarted = new CoordinationRunStore(f.dir, f.host, { reply: async () => { calls.push('duplicate'); return 'x' } })
  expect(restarted.runs('B')[0]!.activity[0]!.detail).toBe('delivery_unconfirmed')
  restarted.tick()
  expect(calls).toEqual(['B'])
  f.runs.stop('A', run.id)
  expect(signal.aborted).toBe(true)
  finish('late')
  await Bun.sleep(5)
  expect(f.runs.runs('A')[0]!.results).toEqual([])
})

test('a new process resumes queued peers without repeating an uncertain claim', () => {
  const root = mkdtempSync(join(tmpdir(), 'coordination-restart-'))
  const owner = new URL('./coordination-run-store.ts', import.meta.url).href
  const source = `
    import { CoordinationRunStore } from ${JSON.stringify(owner)}
    const [directory, phase] = process.argv.slice(-2)
    const host = {
      projectAvailable: id => ['A', 'B', 'C'].includes(id),
      edge: (from, to) => (from === 'A') === (to === 'A') ? null : {
        id: from === 'A' ? to : from, binding: 'synthetic-provider', idle: true,
      },
    }
    const seen = []
    const runs = new CoordinationRunStore(directory, host, {
      reply: async ({ projectId }) => {
        seen.push(projectId)
        if (phase === 'claim') process.exit(0)
        return 'synthetic reply'
      },
    })
    if (phase === 'claim') {
      for (const peer of ['B', 'C']) {
        runs.setPolicy({ fromProjectId: 'A', toProjectId: peer, automation: true, contract: false })
        runs.setPolicy({ fromProjectId: peer, toProjectId: 'A', automation: true, contract: false })
      }
      runs.start({ requestId: 'restart', hubProjectId: 'A', briefs: runs.runApprovals('A').map(peer => ({ ...peer, text: 'synthetic' })) })
      runs.tick()
      process.exit(1)
    }
    runs.tick()
    await Bun.sleep(20)
    const run = runs.runs('A')[0]
    console.log(JSON.stringify({ seen, activity: run.activity, results: run.results }))
  `
  const env = { PATH: process.env.PATH ?? '', TMPDIR: root, CRAFT_CONFIG_DIR: root }
  try {
    const first = Bun.spawnSync([process.execPath, '--no-env-file', '-e', source, root, 'claim'], { env, timeout: 15000 })
    expect(first.exitCode).toBe(0)
    const second = Bun.spawnSync([process.execPath, '--no-env-file', '-e', source, root, 'recover'], { env, timeout: 15000 })
    expect(second.exitCode).toBe(0)
    const receipt = JSON.parse(second.stdout.toString())
    expect(receipt.seen).toEqual(['C'])
    expect(receipt.results).toEqual([{ projectId: 'C', text: 'synthetic reply' }])
    expect(receipt.activity.find((event: { projectId: string }) => event.projectId === 'B').detail).toBe('delivery_unconfirmed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30000)

test('binding changes and unlink/relink revoke queued work and grants', () => {
  const f = fixture({ reply: async () => 'unexpected' })
  f.edges.get('B')!.idle = false
  f.edges.get('C')!.idle = false
  f.runs.start(f.input)
  f.records.draftContract({ id: 'contract', version: '1', fromProjectId: 'A', text: 'exact' })
  const reviewed = [{ projectId: 'B', approval: f.runs.contractGrant('A', 'B')! }]
  f.records.approveContract('A', 'contract', '1', 'exact', reviewed)
  expect(f.records.contracts('B')).toHaveLength(1)
  f.edges.get('B')!.binding = 'provider-2/allow-all'
  f.runs.tick()
  expect(f.runs.runs('B')[0]!.activity[0]!.detail).toBe('authorization_changed')
  f.edges.delete('B')
  expect(f.records.contracts('B')).toEqual([])
  f.edges.set('B', { id: 'new-ab', binding: 'provider-2/allow-all', idle: true })
  expect(f.records.contracts('B')).toEqual([])
  for (const [fromProjectId, toProjectId] of [['A', 'B'], ['B', 'A']] as const) {
    f.runs.setPolicy({ fromProjectId, toProjectId, automation: true, contract: true })
  }
  expect(() => f.runs.start({ ...f.input, requestId: 'previous-review' })).toThrow('COORDINATION_CONFLICT')
  expect(() => f.records.approveContract('A', 'contract', '1', 'exact', reviewed)).toThrow('COORDINATION_CONFLICT')
})

test('contracts require exact immutable text; tasks enforce ownership, dependencies and privacy', () => {
  const f = fixture()
  const run = f.runs.start(f.input)
  const draft = { id: 'contract', version: '1', fromProjectId: 'A', text: 'approved text' }
  f.records.draftContract(draft)
  expect(() => f.records.draftContract({ ...draft, text: 'changed' })).toThrow('COORDINATION_CONFLICT')
  const reviewed = [{ projectId: 'B', approval: f.runs.contractGrant('A', 'B')! }]
  expect(() => f.records.approveContract('A', 'contract', '1', 'changed', reviewed)).toThrow('COORDINATION_CONFLICT')
  f.records.approveContract('A', 'contract', '1', draft.text, reviewed)
  expect(f.records.contracts('B')[0]!.text).toBe(draft.text)
  expect(f.records.contracts('C')).toEqual([])
  const b: CoordinationTask = { id: 'b', runId: run.id, ownerProjectId: 'B', title: 'B task', dependsOnTaskIds: [], status: 'open' }
  const c: CoordinationTask = { id: 'c', runId: run.id, ownerProjectId: 'C', title: 'C task', dependsOnTaskIds: ['b'], status: 'open' }
  f.records.setTask('A', b)
  f.records.setTask('A', c)
  expect(f.records.tasks('C')).toEqual([{ ...c, dependsOnTaskIds: [] }])
  expect(() => f.records.setTask('B', { ...c, status: 'done' })).toThrow('COORDINATION_UNAVAILABLE')
  expect(() => f.records.setTask('C', { ...c, status: 'done' })).toThrow('COORDINATION_CONFLICT')
  expect(() => f.records.setTask('A', { ...b, dependsOnTaskIds: ['c'] })).toThrow('COORDINATION_INVALID')
  f.records.setTask('B', { ...b, status: 'done' })
  f.records.setTask('C', { ...c, status: 'done' })
  expect(() => f.records.setTask('B', b)).toThrow('COORDINATION_CONFLICT')
}, 20000)
