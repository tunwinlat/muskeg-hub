import { describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { NativeTransport } from './transport.ts'

describe('native protocol pipe ownership', () => {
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
})
