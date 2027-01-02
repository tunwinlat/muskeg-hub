import assert from 'node:assert/strict'
import { isAbsolute } from 'node:path'
import { StatusControlExchange } from '../../packages/shared/src/agent/backend/native/status-control.ts'

const fixture = process.argv[2]
assert(fixture && isAbsolute(fixture))
const binding = {
  provider: 'muse', workspace: 'canonical-workspace', profile: 'canonical-profile',
  attachment: 'a', operation: 'o',
} as const

function fixtureFrame(args: string[]): string {
  const result = Bun.spawnSync([fixture!, ...args], { timeout: 5_000, stdout: 'pipe', stderr: 'pipe' })
  assert.equal(result.exitCode, 0, 'Native frame fixture failed')
  assert(result.stdout.length <= 4097, 'Native frame exceeded its bound')
  // MSVC stdout translates the fixture's terminal LF to CRLF.
  return result.stdout.toString().replace(/\r\n$/, '\n')
}

const control = new StatusControlExchange(binding, 'peer-1')
assert.equal(fixtureFrame(['revoke']), control.revokeFrame())
const retirement = fixtureFrame([])
assert.deepEqual(control.acceptRetirement(retirement), { ...binding, kind: 'Drained' })
assert.throws(() => control.acceptRetirement(retirement))

const unrelated = new StatusControlExchange({ ...binding, operation: 'different' }, 'peer-1')
unrelated.revokeFrame()
assert.throws(() => unrelated.acceptRetirement(retirement))
console.log('C++ and TypeScript status control agree on the exact synthetic frame and reject replay and unrelated retirement.')
