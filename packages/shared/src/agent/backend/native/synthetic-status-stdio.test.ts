import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { antigravity } from './antigravity.ts'
import { muse } from './muse.ts'
import { NativeTransport } from './transport.ts'

// Exercises production adapters and framing against an owned synthetic peer.
// A Windows-shaped protocol value does not attest Windows isolation or startup.
for (const [provider, adapter] of [['acp', antigravity], ['msp', muse]] as const) {
  test(`${provider} discovers a synthetic account and model over stdio`, async () => {
    const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), provider], {
      env: {}, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const transport = new NativeTransport(child, 'C:\\synthetic\\workspace')
    try {
      expect(await adapter.status(transport)).toEqual({
        state: 'connected', models: [{ id: 'synthetic-model', name: 'Synthetic model' }],
      })
    } finally {
      transport.close()
      child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
        child.kill()
        await exited
      }
    }
  }, 10_000)

  test(`${provider} cannot report connected after the peer disconnects`, async () => {
    const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures', 'synthetic-status.mjs'), provider, 'disconnect'], {
      env: {}, stdio: ['pipe', 'pipe', 'pipe'],
    })
    const transport = new NativeTransport(child, 'C:\\synthetic\\workspace')
    try {
      const outcome = await adapter.status(transport).catch(() => ({ state: 'disconnected' }))
      expect(outcome.state).not.toBe('connected')
      await transport.closed
    } finally {
      transport.close()
      child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>(resolve => child.once('exit', () => resolve()))
        child.kill()
        await exited
      }
    }
  }, 10_000)
}
