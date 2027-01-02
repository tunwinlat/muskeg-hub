import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { childProtocolConnection } from './transport.ts'
import { dispatchOwnedStatus, type StatusBinding, type StatusRetirement } from './owned-status.ts'

const binding = (provider: StatusBinding['provider']): StatusBinding =>
  ({ provider, workspace: 'w', attachment: 'a', operation: 'o' })

for (const provider of ['antigravity', 'muse'] as const) {
  test(`${provider} status uses the owned control retirement`, async () => {
    const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'),
      provider === 'muse' ? 'msp' : 'acp', 'signed-out'], { env: {}, stdio: 'pipe' })
    const id = binding(provider)
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
    let revoked = false, releases = 0
    const result = await dispatchOwnedStatus({ binding: id, cwd: 'C:\\synthetic\\workspace', protocol: childProtocolConnection(child),
      revoke() { revoked = true; child.stdin.end(); child.kill() },
      async retire() { await closed; return { ...id, kind: 'Drained' } },
    }, id, () => true, new AbortController().signal, () => releases++)
    expect(result.state).toBe('signed-out')
    expect(revoked).toBe(true)
    expect(releases).toBe(1)
  })
}

test('cancellation revokes pending status; mismatched retirement never releases', async () => {
  const id = binding('muse')
  const controller = new AbortController()
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let releases = 0, revoked = false
  const proof: StatusRetirement = { ...id, operation: 'other', kind: 'Drained' }
  const result = dispatchOwnedStatus({ binding: id, cwd: 'C:\\scope',
    protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
    revoke() { revoked = true }, async retire() { return proof },
  }, id, () => true, controller.signal, () => releases++).catch(error => error)
  controller.abort()
  expect(revoked).toBe(true)
  stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { experimentalApi: true } }) + '\n')
  expect(await result).toBeInstanceOf(Error)
  expect(releases).toBe(0)
})

test('stale attachment is refused and quarantined retirement retains lease', async () => {
  const id = binding('antigravity')
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let releases = 0, revoked = false
  const result = await dispatchOwnedStatus({ binding: id, cwd: 'C:\\scope',
    protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
    revoke() { revoked = true }, async retire() { return { ...id, kind: 'Quarantined' } },
  }, id, () => false, new AbortController().signal, () => releases++).catch(error => error)
  expect(result).toBeInstanceOf(Error)
  expect(revoked).toBe(true)
  expect(releases).toBe(0)
})

test('failed revocation remains quarantined even with a matching drain result', async () => {
  const id = binding('muse')
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  let releases = 0, retirementAttempted = false
  await dispatchOwnedStatus({ binding: id, cwd: 'C:\\scope',
    protocol: { stdin, stdout, stderr, closed: new Promise(() => {}) },
    revoke() { throw new Error('close failed') },
    async retire() { retirementAttempted = true; return { ...id, kind: 'Drained' } },
  }, { ...id, attachment: 'stale' }, () => true, new AbortController().signal, () => releases++).catch(() => {})
  expect(retirementAttempted).toBe(true)
  expect(releases).toBe(0)
})

test('abort during retirement suppresses an already received status', async () => {
  const id = binding('muse'), controller = new AbortController()
  const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), 'msp', 'signed-out'],
    { env: {}, stdio: 'pipe' })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let retiring!: () => void, finish!: () => void
  const entered = new Promise<void>(resolve => { retiring = resolve })
  const hold = new Promise<void>(resolve => { finish = resolve })
  const pending = dispatchOwnedStatus({ binding: id, cwd: 'C:\\synthetic\\workspace',
    protocol: childProtocolConnection(child), revoke() { child.stdin.end(); child.kill() },
    async retire() { retiring(); await hold; await closed; return { ...id, kind: 'Drained' } },
  }, id, () => true, controller.signal, () => {}).catch(error => error)
  await entered
  controller.abort()
  finish()
  expect(await pending).toBeInstanceOf(Error)
})
