import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileSmoke } from './mac-file-smoke.mjs'

const paths = { allowed: 'allowed', protected: 'protected', link: 'link', missing: 'missing' }
function api() {
  return { async readFile(path) {
    if (path === 'allowed') return 'synthetic file smoke marker\n'
    if (path === 'protected' || path === 'link') throw new Error('Access denied: protected file')
    throw new Error('file missing')
  } }
}
test('file check accepts protected refusals and verifies recovery', async () => {
  assert.deepEqual(await fileSmoke(api(), paths), { allowed: true, protected: true, symlink: true, missing: true, recovery: true })
})
test('file check rejects a protected read and unrelated failures', async () => {
  for (const broken of ['protected', 'link']) {
    const base = api()
    await assert.rejects(fileSmoke({ readFile: path => path === broken ? 'leaked' : base.readFile(path) }, paths), /not refused/)
    await assert.rejects(fileSmoke({ readFile: path => path === broken ? Promise.reject(new Error('not found')) : base.readFile(path) }, paths), /not refused/)
  }
})
