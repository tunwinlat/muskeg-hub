import { expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import { DurableStatusRegistry, type DurableStatusSnapshot, type TrustedDrainReceipt } from './status-registry.ts'
import { runWindowsNative } from './windows-lifecycle.ts'
import { createVerifiedWindowsStatusCapability, launchVerifiedWindowsStatus, type VerifiedWindowsStatusConnection, type WindowsStatusGrant } from './windows-status-connector.ts'

const scope = { provider: 'muse' as const, workspaceId: 'workspace', profileId: 'stable-profile' }
const operation = '1'.repeat(32)
const grant: WindowsStatusGrant = {
  binding: { ...scope, kind: 'status', attachmentId: 'attachment', operationId: operation,
    hostSessionId: 'peer', requestedCwd: 'C:\\working', policyGeneration: 'current', cwd: 'C:\\scoped' },
  stagedProfilePath: 'C:\\scoped\\profilé',
}

function controlFrame(kind: 'Drained' | 'Quarantined') {
  return new TextEncoder().encode(JSON.stringify({
    version: 1, kind, peer: 'peer', provider: scope.provider, workspace: grant.binding.cwd,
    profile: grant.stagedProfilePath, attachment: 'attachment', operation,
  }) + '\n')
}

async function fixture() {
  let snapshot: DurableStatusSnapshot = { version: 1, unresolved: [], used: [] }
  let receipt: TrustedDrainReceipt = { kind: 'Drained', scope, launchId: operation }
  const token = Object.freeze({})
  const registry = new DurableStatusRegistry({
    read: async () => snapshot,
    commit: async next => { snapshot = next },
    consumeVerifiedDrain: async input => input === token ? receipt : undefined,
  })
  await registry.open()
  const actions: string[] = []
  const response = controlFrame('Drained')
  const partial = response.indexOf(0xc3) + 1
  const connection: VerifiedWindowsStatusConnection = {
    grant,
    provider: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), closed: new Promise(() => {}) },
    stopForwarding: () => { actions.push('forwarding stopped') },
    writeControl: async bytes => {
      expect(actions).toEqual(['forwarding stopped'])
      const frame = new TextDecoder().decode(bytes)
      expect(frame).toBe(new TextDecoder().decode(response).replace('"Drained"', '"revoke"'))
      actions.push('control sent')
    },
    async *readControl() {
      yield response.subarray(0, partial)
      yield response.subarray(partial)
    },
    drainEvidence: () => { actions.push('evidence consumed'); return token },
    close: () => { actions.push('closed') },
  }
  return {
    registry, connection, actions, snapshot: () => snapshot,
    useReceipt(next: TrustedDrainReceipt) { receipt = next },
    async launch() {
      return launchVerifiedWindowsStatus(registry, grant, new AbortController().signal, async () => {
        expect(snapshot.unresolved).toContainEqual({ scope, launchId: operation })
        return connection
      })
    },
  }
}

test('status launch commits its hold and retires through separate control and verified evidence', async () => {
  const f = await fixture()
  const owner = await f.launch()
  expect(owner.protocol).toBe(f.connection.provider)
  await expect(f.launch()).rejects.toThrow('registry refused launch')
  owner.revoke()
  const pending = owner.retire()
  expect(owner.retire()).toBe(pending)
  expect((await pending).kindOfRetirement).toBe('Drained')
  expect(f.actions).toEqual(['forwarding stopped', 'control sent', 'evidence consumed', 'closed'])
  expect(f.snapshot().unresolved).toEqual([])
  await expect(f.launch()).rejects.toThrow('registry refused launch')
})

for (const badReply of ['invalid UTF-8', 'oversize', 'truncated', 'quarantined'] as const) {
  test(`status connector retains the reservation after a ${badReply} reply`, async () => {
    const f = await fixture()
    f.connection.readControl = async function* () {
      if (badReply === 'invalid UTF-8') yield Uint8Array.of(0xff, 10)
      if (badReply === 'oversize') yield new Uint8Array(4097)
      if (badReply === 'truncated') yield new TextEncoder().encode('{')
      if (badReply === 'quarantined') yield controlFrame('Quarantined')
    }
    const owner = await f.launch()
    expect((await owner.retire()).kindOfRetirement).toBe('Quarantined')
    expect(f.actions).toEqual(['forwarding stopped', 'control sent', 'closed'])
    expect(f.snapshot().unresolved).toContainEqual({ scope, launchId: operation })
  })
}

test('a Drained frame cannot release a different operation through its evidence token', async () => {
  const f = await fixture()
  const other = { ...scope, workspaceId: 'other' }
  const launchId = '2'.repeat(32)
  expect(await f.registry.reserve(other, launchId)).toBe(true)
  f.useReceipt({ kind: 'Drained', scope: other, launchId })
  expect((await (await f.launch()).retire()).kindOfRetirement).toBe('Quarantined')
  expect(f.snapshot().unresolved).toEqual([{ scope: other, launchId }, { scope, launchId: operation }])
})

test('unexpected scope is disconnected and login never reaches the status worker', async () => {
  const f = await fixture()
  const launch = async () => { throw new Error('Unexpected launch') }
  await expect(launchVerifiedWindowsStatus(f.registry, { ...grant, binding: { ...grant.binding, kind: 'login' } },
    new AbortController().signal, launch)).rejects.toThrow('empty status scope')
  const swapped = { ...f.connection, grant: { ...grant, stagedProfilePath: 'C:\\other-profile' } }
  await expect(launchVerifiedWindowsStatus(f.registry, grant, new AbortController().signal, async () => swapped))
    .rejects.toThrow('different binding')
  expect(f.actions).toEqual(['closed'])
  expect(f.snapshot().unresolved).toContainEqual({ scope, launchId: operation })
})

test('the native lifecycle consumes the installed-host status capability without adding login or turn authority', async () => {
  const f = await fixture()
  const authority = { workspaceId: scope.workspaceId, workspaceRoot: grant.binding.requestedCwd,
    attachmentId: grant.binding.attachmentId, policyGeneration: grant.binding.policyGeneration,
    signal: new AbortController().signal, isCurrent: () => true }
  const capability = createVerifiedWindowsStatusCapability({
    registry: f.registry,
    authorizeStatus: () => grant,
    launchStatus: async () => {
      expect(f.snapshot().unresolved).toContainEqual({ scope, launchId: operation })
      return f.connection
    },
  })
  for (const kind of ['login', 'turn'] as const) {
    expect(capability.permits('muse', kind)).toBe(false)
  }
  const result = await runWindowsNative(capability, 'muse', 'status', authority,
    new AbortController().signal, async rpc => rpc.cwd)
  expect(result).toBe(grant.binding.cwd)
  expect(f.snapshot().unresolved).toEqual([])
})
