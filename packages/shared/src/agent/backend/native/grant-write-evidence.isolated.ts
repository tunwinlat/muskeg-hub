import { expect, mock, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeTransport } from './transport.ts'

// The version string is irrelevant to this wire test; the adapter and transport remain real.
mock.module('../../../version/index.ts', () => ({ getAppVersion: () => '0.0.0-fixture' }))
const { antigravity } = await import('./antigravity.ts')
const { muse } = await import('./muse.ts')

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Synthetic peer timed out')), 3_000)
    })])
  } finally { clearTimeout(timer) }
}

// Count writes at the actual pipe, without retaining or logging protocol content.
for (const [provider, adapter] of [['antigravity', antigravity], ['muse', muse]] as const) {
  for (const state of ['current', 'revoked', 'throws'] as const) {
    test(`${provider} ${state} approval boundary counts actual stdio writes`, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'grant-write-evidence-')))
      writeFileSync(join(root, provider + '-signed-in'), '')
      const child = spawn(process.execPath, [join(import.meta.dir, 'fixtures/windows-direct-runtime.ts'), provider, root, provider === 'muse' ? 'serve' : 'acp'], {
        cwd: root, env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', MUSE_NO_AUTO_UPDATE: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
      })
      const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
      let current = true, boundary = false
      const counts = { requests: 0, replies: 0, notifications: 0, bytes: 0 }
      const write = child.stdin.write.bind(child.stdin)
      child.stdin.write = ((data: string | Uint8Array, ...args: unknown[]) => {
        if (boundary) {
          const frame = JSON.parse(data.toString())
          counts.bytes += Buffer.byteLength(data)
          if (typeof frame.method === 'string') counts[frame.id === undefined ? 'notifications' : 'requests']++
          else counts.replies++
        }
        return (write as any)(data, ...args)
      }) as typeof child.stdin.write
      const rpc = new NativeTransport(child, root, () => {
        if (!current && state === 'throws') throw new Error('synthetic authority failure')
        return current
      })
      const entered = Promise.withResolvers<void>(), approval = Promise.withResolvers<boolean>()
      const turn = adapter.turn(rpc, { cwd: root, model: 'fixture-model', prompt: 'fixture prompt',
        signal: new AbortController().signal, permissionMode: 'allow-all', onSession() {}, onEvent() {},
        approve: () => { entered.resolve(); return approval.promise },
      }).then(() => 'completed', () => 'refused')
      try {
        await bounded(Promise.race([entered.promise, turn.then(() => { throw new Error('Approval not reached') })]))
        boundary = true
        if (state !== 'current') current = false
        approval.resolve(true)
        expect(await bounded(turn)).toBe(state === 'current' ? 'completed' : 'refused')
        expect(counts.requests).toBe(state === 'current' && provider === 'muse' ? 1 : 0)
        expect(counts.replies).toBe(state === 'current' && provider === 'antigravity' ? 1 : 0)
        expect(counts.notifications).toBe(0)
        if (state === 'current') expect(counts.bytes).toBeGreaterThan(0)
        else expect(counts.bytes).toBe(0)
      } finally {
        approval.resolve(false)
        rpc.close()
        child.stdin.end()
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        await bounded(exited)
        rmSync(root, { recursive: true, force: true })
      }
    }, 10_000)
  }
}
