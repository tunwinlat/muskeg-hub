import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { NativeTransport, retainUntilDrain } from './transport.ts'

describe('native protocol pipe ownership', () => {
  test('releases only after affirmative drain evidence', async () => {
    let releaseCount = 0
    let finish!: (value: boolean) => void
    const drain = new Promise<boolean>(resolve => { finish = resolve })
    retainUntilDrain(drain, () => { releaseCount++ })
    await Promise.resolve()
    expect(releaseCount).toBe(0)
    finish(true)
    await Promise.resolve()
    expect(releaseCount).toBe(1)
    retainUntilDrain(Promise.resolve(false), () => { releaseCount++ })
    retainUntilDrain(Promise.reject(new Error('no evidence')), () => { releaseCount++ })
    await Promise.resolve()
    expect(releaseCount).toBe(1)
  })
  test('exchanges a response and rejects a reply after connection closure', async () => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    let end!: () => void
    const closed = new Promise<void>(resolve => { end = resolve })
    const rpc = new NativeTransport({ stdin, stdout, stderr, closed }, '/scoped')
    let written = ''
    stdin.on('data', chunk => { written += chunk.toString() })
    const first = rpc.request('initialize', {})
    await new Promise(resolve => setImmediate(resolve))
    expect(JSON.parse(written).method).toBe('initialize')
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }) + '\n')
    expect(await first).toEqual({ ok: true })
    const second = rpc.request('status', {})
    const rejected = second.catch(error => error)
    end()
    await rpc.closed
    stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }) + '\n')
    expect((await rejected).message).toBe('Native agent connection closed')
    expect(() => rpc.notify('cancel', {})).toThrow('Native agent disconnected')
  })
  test('revocation fences buffered replies and awaited approval replies before the next write', async () => {
    for (const method of ['session/request_permission', 'permission/approve']) {
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
      let current = true, revoked = 0, written = ''
      const rpc = new NativeTransport({ stdin, stdout, stderr, closed: new Promise(() => {}) }, '/scoped',
        () => current, () => { revoked++ })
      stdin.on('data', chunk => { written += chunk.toString() })
      let resolve!: (value: unknown) => void
      rpc.onRequest(() => new Promise(done => { resolve = done }))
      stdout.write(JSON.stringify({ jsonrpc: '2.0', method, id: 17, params: {} }) + '\n')
      await Promise.resolve()
      current = false
      resolve({ allowed: true })
      await rpc.closed
      expect(written).toBe('')
      expect(revoked).toBe(1)
    }
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
    let current = true, notified = false
    const rpc = new NativeTransport({ stdin, stdout, stderr, closed: new Promise(() => {}) }, '/scoped', () => current)
    rpc.onNotification(() => { notified = true })
    const pending = rpc.request('session/start', {}).catch(error => error)
    current = false
    stdout.write('{"jsonrpc":"2.0","id":1,"result":{}}\n{"jsonrpc":"2.0","method":"event"}\n')
    expect((await pending).message).toBe('Native agent connection closed')
    expect(notified).toBe(false)
    expect(() => rpc.notify('turn/start', {})).toThrow()
  })
})
