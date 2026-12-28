import { expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CoordinationRunStore, type CoordinationHost } from './coordination-run-store'
import { CoordinationRecords } from './coordination-records'
import type { CoordinationTask } from './coordination-contract'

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

test('deduplication and peer views preserve distinct briefs', () => {
  const { runs, input } = fixture()
  const run = runs.start(input)
  expect(runs.start(input).id).toBe(run.id)
  expect(() => runs.start({ ...input, briefs: [{ ...input.briefs[0]!, text: 'changed' }] })).toThrow('COORDINATION_CONFLICT')
  expect(runs.runs('B')[0]!.briefs).toEqual([{ projectId: 'B', text: 'brief B' }])
  expect(runs.runs('C')[0]!.briefs).toEqual([{ projectId: 'C', text: 'brief C' }])
  expect(runs.policies('B').some(p => p.fromProjectId === 'C' || p.toProjectId === 'C')).toBe(false)
}, 20000)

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
