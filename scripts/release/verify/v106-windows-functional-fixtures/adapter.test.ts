import { test, expect } from 'bun:test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { muse, museEphemeralTurn } from '../../../../packages/shared/src/agent/backend/native/muse.ts'
import { NativeTransport } from '../../../../packages/shared/src/agent/backend/native/transport.ts'

// The caller supplies either a published Windows executable or a portable local DLL.
function launch(privateHome = false) {
  const executable = process.env.FIXTURE_EXE
  const dll = process.env.FIXTURE_DLL
  if (!executable && !dll) throw new Error('set FIXTURE_EXE or FIXTURE_DLL')
  const root = process.platform === 'win32' ? 'C:\\synthetic-private' : '/synthetic-private'
  const child = spawn(executable || 'dotnet', [...(executable ? [] : [dll!]), 'serve', ...(privateHome ? ['--no-session-log'] : [])], {
    env: { ...process.env, ...(privateHome ? { XDG_DATA_HOME: root } : {}) }, stdio: 'pipe',
  })
  return { child, rpc: new NativeTransport(child, process.cwd()), privateHome: join(root, 'muse') }
}

const fixtureTest = test.skipIf(!process.env.FIXTURE_EXE && !process.env.FIXTURE_DLL)
fixtureTest('real Muse adapter accepts synthetic status and both permission outcomes', async () => {
  const status = launch()
  expect(await muse.status(status.rpc)).toEqual({ state: 'connected', models: [{ id: 'synthetic-muse-model', name: 'Synthetic fixture (offline)' }] })
  const statusExit = once(status.child, 'exit'); status.child.stdin.end(); await statusExit
  for (const approved of [false, true]) {
    const p = launch(); const events: any[] = []
    await muse.turn(p.rpc, { cwd: process.cwd(), model: 'synthetic-muse-model', prompt: 'SYNTHETIC_MUSE_PERMISSION',
      permissionMode: 'allow-all', signal: new AbortController().signal, onEvent: e => events.push(e), onSession: () => {}, approve: async () => approved })
    expect(events).toContainEqual({ type: 'text_complete', text: `SYNTHETIC_MUSE_PERMISSION_${approved ? 'ALLOW' : 'DENY'}` })
    const exited = once(p.child, 'exit'); p.child.stdin.end(); await exited
  }
})

fixtureTest('real Muse adapter requires and accepts the ephemeral handshake', async () => {
  const p = launch(true); const events: any[] = []
  await museEphemeralTurn(p.rpc, { cwd: process.cwd(), model: 'synthetic-muse-model', prompt: 'SYNTHETIC_MUSE_COMPLETE',
    permissionMode: 'allow-all', signal: new AbortController().signal, onEvent: e => events.push(e), onSession: () => {}, approve: async () => false }, p.privateHome)
  expect(events).toContainEqual({ type: 'text_complete', text: 'SYNTHETIC_MUSE_COMPLETE_OK' })
  const exited = once(p.child, 'exit'); p.child.stdin.end(); await exited
  const bad = launch(true)
  await expect(museEphemeralTurn(bad.rpc, { cwd: process.cwd(), model: 'synthetic-muse-model', prompt: 'SYNTHETIC_MUSE_COMPLETE',
    permissionMode: 'allow-all', signal: new AbortController().signal, onEvent: () => {}, onSession: () => {}, approve: async () => false }, join(p.privateHome, 'wrong'))).rejects.toThrow('private ephemeral host')
  const badExit = once(bad.child, 'exit'); bad.child.stdin.end(); await badExit
})
