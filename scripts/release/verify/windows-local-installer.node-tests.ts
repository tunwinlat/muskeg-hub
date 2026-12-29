import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createWindowsLocalInstallerClient, WindowsLocalInstallerClient,
} from '../../../apps/electron/src/main/renderer-transport/windows-installer-client.ts'
import type {
  InstallerRequest, LocalInstallerBinding, LocalInstallerPeer,
} from '../../../apps/electron/src/main/renderer-transport/windows-installer-client.ts'

const bridge = process.env.MUSKEG_TEST_INSTALLER_BRIDGE
const endpoints = process.env.MUSKEG_TEST_INSTALLER_ENDPOINTS
const worker = fileURLToPath(new URL('./windows-local-installer-peer.fixture.ts', import.meta.url))
const binding: LocalInstallerBinding = {
  host: 'host-1', workspace: 'workspace-1', attachment: 'attachment-1', current: () => true,
}

function fixture(modes: string[], mismatched = false) {
  const sent: InstallerRequest[] = []
  const children: Promise<unknown>[] = []
  const client = new WindowsLocalInstallerClient(async signal => {
    const mode = modes.shift() ?? 'normal'
    const child = spawn(bridge!, [process.execPath, worker, mode, mismatched ? 'mismatch' : 'match', String(process.pid)],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    child.stdin.on('error', () => {})
    children.push(once(child, 'close'))
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const close = () => { if (!child.killed && child.exitCode === null) child.kill() }
    // Terminating the test bridge closes its Windows pipe even if the fixture
    // is deliberately withholding a reply.
    signal.addEventListener('abort', close, { once: true })
    const attestation = await lines.next()
    signal.removeEventListener('abort', close)
    if (attestation.value !== 'ATTESTED' || signal.aborted) { close(); return }
    const peer: LocalInstallerPeer = {
      attest: () => child.exitCode === null && child.signalCode === null,
      async exchange(request) {
        sent.push(request)
        child.stdin.write(JSON.stringify(request) + '\n')
        const frame = await lines.next()
        if (frame.done || typeof frame.value !== 'string' || frame.value.length > 4096) return
        return JSON.parse(frame.value)
      },
      close,
    }
    return peer
  })
  return {
    client, sent,
    async close() { client.close(); await Promise.allSettled(children) },
  }
}

test('shipped connector fails closed with no owner-approved helper', async () => {
  const client = createWindowsLocalInstallerClient()
  for (const intent of ['status', 'install', 'update', 'cancelOperation']) {
    const reply = await client.invoke(binding, 'antigravity', intent)
    assert.equal(reply.state, 'unsupported')
    assert.equal(reply.runtime?.canInstall, false)
    assert.equal(reply.runtime?.canUpdate, false)
  }
  client.close()
})

for (const [mode, description] of [
  ['mutual', 'both native endpoints attest the held local process before exchanging data'],
  ['wrong-server', 'native client refuses an unrelated expected server'],
  ['wrong-client', 'native server refuses an unrelated expected client before sending data'],
] as const) {
  test(description, { skip: !endpoints, timeout: 25_000 }, async () => {
    const child = spawn(endpoints!, [mode, String(process.pid)],
      { stdio: 'ignore', windowsHide: true, timeout: 20_000 })
    assert.deepEqual(await once(child, 'close'), [0, null])
  })
}

test('native bridge attests the expected local helper before sending operation-bound cancellation',
  { skip: !bridge, timeout: 30_000 }, async () => {
    const f = fixture(['normal'])
    try {
      assert.equal((await f.client.invoke(binding, 'muse', 'install')).runtime?.operation?.phase, 'checking')
      assert.equal((await f.client.invoke({ ...binding, workspace: 'other' }, 'muse', 'cancelOperation')).state,
        'unsupported')
      assert.equal((await f.client.invoke(binding, 'muse', 'cancelOperation')).state, 'cancelled')
      assert.deepEqual(f.sent.map(item => item.intent), ['install', 'cancelOperation'])
      assert.equal(f.sent[0]!.operation, f.sent[1]!.operation)
      assert.equal(f.sent[1]!.workspace, binding.workspace)
      assert.notEqual(f.sent[0]!.request, f.sent[1]!.request)
      assert.deepEqual(Object.keys(f.sent[0]!).sort(),
        ['attachment', 'host', 'intent', 'operation', 'protocol', 'provider', 'request', 'workspace'])
    } finally { await f.close() }
  })

test('wrong native process and mismatched workspace reply are refused', { skip: !bridge, timeout: 30_000 }, async () => {
  const wrong = fixture(['normal'], true)
  const foreign = fixture(['foreign-workspace'])
  try {
    assert.equal((await wrong.client.invoke(binding, 'muse', 'install')).state, 'unsupported')
    assert.equal(wrong.sent.length, 0)
    assert.equal((await foreign.client.invoke(binding, 'muse', 'install')).state, 'unsupported')
  } finally { await Promise.all([wrong.close(), foreign.close()]) }
})

test('losing the peer clears the operation and the restarted peer only receives a read request',
  { skip: !bridge, timeout: 30_000 }, async () => {
    const f = fixture(['restart', 'normal'])
    try {
      assert.equal((await f.client.invoke(binding, 'antigravity', 'install')).state, 'pending')
      assert.equal((await f.client.invoke(binding, 'antigravity', 'operationStatus')).state, 'unsupported')
      assert.equal((await f.client.invoke(binding, 'antigravity', 'cancelOperation')).state, 'unsupported')
      assert.equal((await f.client.invoke(binding, 'antigravity', 'status')).state, 'missing')
      assert.deepEqual(f.sent.map(item => item.intent), ['install', 'operationStatus', 'status'])
      assert.equal(f.sent[2]!.operation, null)
    } finally { await f.close() }
  })

test('workspace rotation closes an in-flight installer peer and refuses old operation replay',
  { skip: !bridge, timeout: 30_000 }, async () => {
    const f = fixture(['stalled', 'normal'])
    let current = true
    const old = { ...binding, current: () => current }
    try {
      const pending = f.client.invoke(old, 'muse', 'update')
      const deadline = Date.now() + 5000
      while (f.sent.length === 0 && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(f.sent.length, 1)
      current = false
      f.client.revokeStale()
      assert.equal((await pending).state, 'unsupported')
      assert.equal((await f.client.invoke(old, 'muse', 'cancelOperation')).state, 'unsupported')
      const fresh = { ...binding, workspace: 'workspace-2', attachment: 'attachment-2' }
      assert.equal((await f.client.invoke(fresh, 'muse', 'status')).state, 'missing')
      assert.deepEqual(f.sent.map(item => item.intent), ['update', 'status'])
    } finally { await f.close() }
  })
