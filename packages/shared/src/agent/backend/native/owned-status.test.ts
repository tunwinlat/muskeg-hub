import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { childProtocolConnection } from './transport.ts'
import { dispatchOwnedStatus, StatusQuarantinedError, StatusReservations, type StatusBinding, type StatusRetirement } from './owned-status.ts'
import { StatusControlExchange } from './status-control.ts'

const binding = (provider: StatusBinding['provider']): StatusBinding =>
  ({ provider, workspace: 'w', profile: 'p', attachment: 'a', operation: 'o' })

const scopeFor = (id: StatusBinding) => ({ provider: id.provider, workspaceId: "stable-workspace", profileId: "stable-profile" })

function fence(id: StatusBinding) {
  const registry = new StatusReservations()
  const reservation = registry.reserve(scopeFor(id), id, () => true)!
  return { registry, reservation }
}

test('reservation requires current authority and isolates provider and profile keys', () => {
  const registry = new StatusReservations(), id = binding('muse')
  expect(registry.reserve(scopeFor(id), id, () => false)).toBeUndefined()
  expect(registry.reserve(scopeFor(id), id, () => true)).toBeDefined()
  expect(registry.reserve(scopeFor(id), { ...id, attachment: 'other' }, () => true)).toBeUndefined()
  expect(registry.reserve({ ...scopeFor(id), profileId: 'other' }, { ...id, profile: 'other' }, () => true)).toBeDefined()
  expect(registry.reserve({ ...scopeFor(id), provider: 'antigravity' }, { ...id, provider: 'antigravity' }, () => true)).toBeDefined()
})

for (const provider of ['antigravity', 'muse'] as const) {
  test(`${provider} status uses the owned control retirement`, async () => {
    const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'),
      provider === 'muse' ? 'msp' : 'acp', 'signed-out'], { env: {}, stdio: 'pipe' })
    const id = binding(provider)
    const control = new StatusControlExchange(id, 'synthetic-peer')
    const { registry, reservation } = fence(id)
    expect(registry.reserve(scopeFor(id), id, () => true)).toBeUndefined()
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    let revoked = false, releases = 0
    const result = await dispatchOwnedStatus({ binding: id, cwd: 'C:\\synthetic\\workspace', protocol: childProtocolConnection(child),
      revoke() { revoked = true; control.revokeFrame(); child.stdin.end(); child.kill() },
      async retire() {
        await closed
        return control.acceptRetirement(JSON.stringify({ version: 1, kind: 'Drained', peer: 'synthetic-peer', ...id }) + '\n')
      },
    }, registry, reservation, () => true, new AbortController().signal, () => releases++)
    expect(result.state).toBe('signed-out')
    expect(revoked).toBe(true)
    expect(releases).toBe(1)
    expect(registry.reserve(scopeFor(id), { ...id, workspace: 'fresh-workspace', profile: 'fresh-profile', attachment: 'next', operation: 'next' }, () => true)).toBeDefined()
  })
}

test('signed-out reply cannot hide quarantined retirement', async () => {
  const id = binding('muse'), { registry, reservation } = fence(id)
  const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), 'msp', 'signed-out'],
    { env: {}, stdio: 'pipe' })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let released = false
  const result = await dispatchOwnedStatus({ binding: id, cwd: 'C:\\synthetic\\workspace',
    protocol: childProtocolConnection(child), revoke() { child.stdin.end(); child.kill() },
    async retire() { await closed; return { ...id, kind: 'Quarantined' } },
  }, registry, reservation, () => true, new AbortController().signal, () => { released = true }).catch(error => error)
  expect(result).toBeInstanceOf(StatusQuarantinedError)
  expect(released).toBe(false)
  const replacement = { ...id, workspace: 'fresh-workspace', profile: 'fresh-profile', attachment: 'next', operation: 'next' }
  expect(registry.reserve(scopeFor(id), replacement, () => true)).toBeUndefined()
  expect(registry.reserve({ ...scopeFor(id), profileId: 'unrelated' }, replacement, () => true)).toBeDefined()
})

test('cancellation revokes pending status; mismatched retirement never releases', async () => {
  const id = binding('muse')
  const { registry, reservation } = fence(id)
  const controller = new AbortController()
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let releases = 0, revoked = false
  const proof: StatusRetirement = { ...id, operation: 'other', kind: 'Drained' }
  const result = dispatchOwnedStatus({ binding: id, cwd: 'C:\\scope',
    protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
    revoke() { revoked = true }, async retire() { return proof },
  }, registry, reservation, () => true, controller.signal, () => releases++).catch(error => error)
  controller.abort()
  expect(revoked).toBe(true)
  stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { experimentalApi: true } }) + '\n')
  expect(await result).toBeInstanceOf(StatusQuarantinedError)
  expect(releases).toBe(0)
  expect(registry.reserve(scopeFor(id), { ...id, operation: 'next' }, () => true)).toBeUndefined()
})

test('stale attachment is refused and quarantined retirement retains lease', async () => {
  const id = binding('antigravity')
  const { registry, reservation } = fence(id)
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let releases = 0, revoked = false
  const result = await dispatchOwnedStatus({ binding: id, cwd: 'C:\\scope',
    protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
    revoke() { revoked = true }, async retire() { return { ...id, kind: 'Quarantined' } },
  }, registry, reservation, () => false, new AbortController().signal, () => releases++).catch(error => error)
  expect(result).toBeInstanceOf(StatusQuarantinedError)
  expect(revoked).toBe(true)
  expect(releases).toBe(0)
  expect(registry.reserve(scopeFor(id), id, () => true)).toBeUndefined()
})

test('failed revocation remains quarantined even with a matching drain result', async () => {
  const id = binding('muse')
  const { registry, reservation } = fence(id)
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let releases = 0, retirementAttempted = false
  await dispatchOwnedStatus({ binding: id, cwd: 'C:\\scope',
    protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
    revoke() { throw new Error('close failed') },
    async retire() { retirementAttempted = true; return { ...id, kind: 'Drained' } },
  }, registry, reservation, () => false, new AbortController().signal, () => releases++).catch(() => {})
  expect(retirementAttempted).toBe(true)
  expect(releases).toBe(0)
})

test('unavailable retirement proof retains the reservation', async () => {
  const id = binding('muse'), { registry, reservation } = fence(id)
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let released = false
  const result = await dispatchOwnedStatus({ binding: id, cwd: 'C:\\scope',
    protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
    revoke() {}, async retire() { throw new Error('control unavailable') },
  }, registry, reservation, () => false, new AbortController().signal, () => { released = true }).catch(error => error)
  expect(result).toBeInstanceOf(StatusQuarantinedError)
  expect(released).toBe(false)
  expect(registry.reserve(scopeFor(id), { ...id, operation: 'next' }, () => true)).toBeUndefined()
})

test('abort during retirement suppresses an already received status', async () => {
  const id = binding('muse'), controller = new AbortController()
  const { registry, reservation } = fence(id)
  const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), 'msp', 'signed-out'],
    { env: {}, stdio: 'pipe' })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let retiring!: () => void, finish!: () => void
  const entered = new Promise<void>(resolve => { retiring = resolve })
  const hold = new Promise<void>(resolve => { finish = resolve })
  const pending = dispatchOwnedStatus({ binding: id, cwd: 'C:\\synthetic\\workspace',
    protocol: childProtocolConnection(child), revoke() { child.stdin.end(); child.kill() },
    async retire() { retiring(); await hold; await closed; return { ...id, kind: 'Drained' } },
  }, registry, reservation, () => true, controller.signal, () => {}).catch(error => error)
  await entered
  controller.abort()
  finish()
  expect(await pending).toBeInstanceOf(Error)
})
