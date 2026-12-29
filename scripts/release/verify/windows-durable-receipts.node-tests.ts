import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DurableLaunchReceipts } from './windows-durable-receipts.ts'
import { FixtureDatabase } from './windows-installer-journal.ts'
import type { LaunchBinding, LaunchReceipt } from './windows-launch-grants.ts'

const binding: LaunchBinding = {
  userSid: 'S-1-5-21-1-2-3-1001', connectionId: 'connection', workspaceId: 'workspace',
  attachmentGeneration: 'attachment', operationId: 'operation', action: 'turn',
  provider: 'muse', catalogRevision: 'catalog',
}
const receiptBytes = Buffer.byteLength(JSON.stringify(binding)) + 32
const base = {
  unresolvedEntries: 3, unresolvedBytes: 3 * receiptBytes,
  completedEntries: 256, completedBytes: 20_000, completedAgeMs: 10_000,
}
const receipt = (index: number, local = binding): LaunchReceipt => ({
  id: index.toString(16).padStart(32, '0'), binding: local, state: 'unresolved',
})

function open(limits = base) {
  const path = join(mkdtempSync(join(tmpdir(), 'muskeg-receipt-journal-')), 'profile.sqlite')
  const journal = new FixtureDatabase(path)
  let now = 1000
  const store = new DurableLaunchReceipts(journal, limits, () => now)
  return { path, journal, store, advance: (ms: number) => { now += ms }, time: () => now }
}

test('preserves unresolved and quarantined evidence under durable count and byte pressure', () => {
  const f = open({ ...base, completedEntries: 2, completedBytes: 2 * receiptBytes + 80 })
  try {
    assert.equal(f.store.reserve(receipt(1)), true)
    assert.equal(f.store.reserve(receipt(2)), true)
    assert.equal(f.store.settle(receipt(2).id, 'quarantined'), true)
    assert.equal(f.store.reserve(receipt(3, { ...binding, operationId: 'larger' + 'X'.repeat(100) })), false)
    for (const index of [4, 5, 6]) {
      assert.equal(f.store.reserve(receipt(index)), true)
      assert.equal(f.store.reserve(receipt(99)), false)
      f.advance(1)
      assert.equal(f.store.settle(receipt(index).id, 'completed'), true)
    }
    assert.equal(f.store.find(receipt(4).id), undefined)
    assert.equal(f.store.find(receipt(5).id)?.state, 'completed')
    assert.equal(f.store.find(receipt(6).id)?.state, 'completed')
    assert.equal(f.store.find(receipt(1).id)?.state, 'unresolved')
    assert.equal(f.store.find(receipt(2).id)?.state, 'quarantined')
    assert.equal(f.store.settle(receipt(2).id, 'completed'), false)
  } finally { f.journal.close() }
})

test('a fresh process enforces completed age and byte limits without dropping unresolved rows', () => {
  const limits = { ...base, completedBytes: receiptBytes, completedAgeMs: 10 }
  const f = open(limits)
  for (const index of [1, 2, 3, 4]) {
    assert.equal(f.store.reserve(receipt(index)), true)
    if (index === 2) assert.equal(f.store.settle(receipt(index).id, 'quarantined'), true)
    if (index >= 3) {
      f.advance(1)
      assert.equal(f.store.settle(receipt(index).id, 'completed'), true)
    }
  }
  assert.equal(f.store.find(receipt(3).id), undefined)
  assert.equal(f.store.find(receipt(4).id)?.state, 'completed')
  const now = f.time() + limits.completedAgeMs
  f.journal.close()
  const code = `
    import assert from 'node:assert/strict';
    const { FixtureDatabase } = await import(process.argv[1]);
    const { DurableLaunchReceipts } = await import(process.argv[2]);
    const config = JSON.parse(process.argv[3]);
    const database = new FixtureDatabase(config.path);
    try {
      const store = new DurableLaunchReceipts(database, config.limits, () => config.now);
      const [unresolved, quarantined, retired] = config.ids;
      assert.equal(store.find(retired)?.state, 'completed');
      store.rotate();
      assert.equal(store.find(retired), undefined);
      assert.equal(store.find(unresolved)?.state, 'unresolved');
      assert.equal(store.find(quarantined)?.state, 'quarantined');
    } finally { database.close() }
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code,
    new URL('./windows-installer-journal.ts', import.meta.url).href,
    new URL('./windows-durable-receipts.ts', import.meta.url).href,
    JSON.stringify({ path: f.path, limits, now, ids: [1, 2, 4].map(index => receipt(index).id) }),
  ], { encoding: 'utf8', timeout: 10_000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
})
