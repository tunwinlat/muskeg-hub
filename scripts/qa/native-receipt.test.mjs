import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createReceipt } from './native-receipt.mjs'

test('receipt preserves outcome and transport and refuses ambiguous results', () => {
  const fields = { revision: 'a'.repeat(40), artifactSha256: 'b'.repeat(64), transport: 'local-workspace', environment: 'installed' }
  assert.throws(() => createReceipt({ ...fields, revision: 'short' }))
  assert.throws(() => createReceipt({ ...fields, transport: 'unknown' }))
  const receipt = createReceipt(fields)
  assert.throws(() => receipt.record('gate', 'pass', ''))
  assert.throws(() => receipt.record('gate', 'skipped', 'reason'))
  receipt.record('gate', 'unsupported', 'Native host rejected the operation')
  assert.throws(() => receipt.record('gate', 'pass', 'duplicate'))
  const path = join(mkdtempSync(join(tmpdir(), 'native-receipt-')), 'receipt.json')
  receipt.save(path)
  assert.throws(() => receipt.save(path))
  const result = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(result.transport, 'local-workspace')
  assert.equal(result.checks[0].outcome, 'unsupported')
  assert.equal(result.revision, fields.revision)
})
