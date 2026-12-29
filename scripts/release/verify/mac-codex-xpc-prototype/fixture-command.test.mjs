import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createFixedReadAdmission } from './fixture-command.mjs'

const stage = '/isolated stage'
const request = { id: 2, method: 'process/start', params: {
  processId: 'probe-1', cwd: 'file:///isolated%20stage', argv: ['/bin/zsh', '-c', '/bin/cat probe.txt'],
  env: { SYNTHETIC_CONTROLLER_MARKER: 'fixture' },
} }

test('reconstructs the one admitted read with a credential-free environment', () => {
  const admit = createFixedReadAdmission(stage)
  const command = admit(request)
  assert.deepEqual(command.params.argv, ['/bin/cat', 'probe.txt'])
  assert.deepEqual(Object.keys(command.params.env), ['PATH', 'HOME', 'TMPDIR'])
  assert.throws(() => admit(request))
  assert.equal(admit({ id: 3, method: 'process/read', params: { processId: 'probe-1' } }).params.maxBytes, 8192)
  assert.throws(() => admit({ id: 3, method: 'process/read', params: { processId: 'other' } }))
})

test('refuses requests outside the synthetic scope', () => {
  const admit = createFixedReadAdmission(stage)
  assert.throws(() => admit({ ...request, params: { ...request.params, cwd: 'file:///unrelated' } }))
  assert.throws(() => admit({ ...request, params: { ...request.params, argv: ['/bin/cat', 'different.txt'] } }))
  assert.throws(() => admit({ id: 4, method: 'fs/readFile', params: { path: 'file:///unrelated' } }))
  assert.throws(() => admit({ id: 4, method: 'fs/writeFile', params: { path: 'file:///isolated%20stage/probe.txt' } }))
})
