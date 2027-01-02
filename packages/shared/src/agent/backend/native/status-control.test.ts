import { expect, test } from 'bun:test'
import { StatusControlExchange } from './status-control.ts'
import type { StatusBinding } from './owned-status.ts'

const binding: StatusBinding = { provider: 'muse', workspace: 'canonical-workspace', profile: 'canonical-profile', attachment: 'a', operation: 'o' }
const frame = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  version: 1, kind: 'Drained', peer: 'peer-1', ...binding, ...overrides,
}) + '\n'

test('control exchange binds an operation and consumes a single retirement', () => {
  const control = new StatusControlExchange(binding, 'peer-1')
  expect(JSON.parse(control.revokeFrame())).toEqual({ version: 1, kind: 'revoke', peer: 'peer-1', ...binding })
  expect(control.acceptRetirement(frame())).toEqual({ ...binding, kind: 'Drained' })
  expect(() => control.acceptRetirement(frame())).toThrow()
  expect(() => control.revokeFrame()).toThrow()
})

test('wrong peer, stale scope, malformed and oversized frames permanently refuse', () => {
  for (const bad of [frame({ peer: 'peer-2' }), frame({ operation: 'old' }), frame({ profile: 'other' }),
    frame({ kind: 'ok' }), frame({ unexpected: true }), frame().trim(), 'x'.repeat(4097) + '\n',
    frame().replace('"version":1', '"version":1,"version":1')]) {
    const control = new StatusControlExchange(binding, 'peer-1')
    control.revokeFrame()
    expect(() => control.acceptRetirement(bad)).toThrow()
    expect(() => control.acceptRetirement(frame())).toThrow()
  }
})

test('retirement before revocation and invalid identities are refused', () => {
  const control = new StatusControlExchange(binding, 'peer-1')
  expect(() => control.acceptRetirement(frame())).toThrow()
  expect(() => control.revokeFrame()).toThrow()
  expect(() => new StatusControlExchange({ ...binding, operation: 'bad\nvalue' }, 'peer-1')).toThrow()
})

test('extra binding properties cannot replace control fields', () => {
  const input = { ...binding, kind: 'Drained', peer: 'other', version: 2 }
  const control = new StatusControlExchange(input, 'peer-1')
  expect(JSON.parse(control.revokeFrame())).toEqual({ version: 1, kind: 'revoke', peer: 'peer-1', ...binding })
})
