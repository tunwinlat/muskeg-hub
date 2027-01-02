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
  const receipt: TrustedDrainReceipt = { kind: 'Drained', scope, launchId: operation }
  const token = Object.freeze({})
  const registry = new DurableStatusRegistry({
    read: async () => snapshot,
    commit: async next => { snapshot = next },
    consumeVerifiedDrain: async input => input === token ? receipt : undefined,
  })
  await registry.open()
  const actions: string[] = []
  let commitRefused = false
  const response = controlFrame('Drained')
  const partial = response.indexOf(0xc3) + 1
  const connection: VerifiedWindowsStatusConnection = {
    grant,
    provider: { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), closed: new Promise(() => {}) },
    stopForwarding: () => { actions.push('forwarding stopped') },
    writeControl: async bytes => {
      expect(actions).toEqual(['forwarding stopped'])
      const frame = new TextDecoder().decode(bytes)
      expect(frame).toBe(new TextDecoder().decode(response).replace(''Drained'', ''revoke''))
      actions.push('control sent')
    },
    async *readControl() {
      if (commitRefused || !await registry.settle(token, { scope, launchId: operation })) {
        yield controlFrame('Quarantined')
        return
      }
      actions.push('native settlement')
      yield response.subarray(0, partial)
      yield response.subarray(partial)
    },
    close: () => { actions.push('closed') },
  }
  async function nativeLaunch(): Promise<VerifiedWindowsStatusConnection> {
    if (!await registry.reserve(scope, operation)) throw new Error('registry refused launch')
    expect(snapshot.unresolved).toContainEqual({ scope, launchId: operation })
    return connection
  }
  return {
    connection, actions, nativeLaunch, snapshot: () => snapshot,
    refuseCommit() { commitRefused = true },
    launch: () => launchVerifiedWindowsStatus(grant, new AbortController().signal, nativeLaunch),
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
  expect(f.actions).toEqual(['forwarding stopped', 'control sent', 'native settlement', 'closed'])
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

test('a Drained frame for a different operation cannot release the scope', async () => {
  const f = await fixture()
  f.connection.readControl = async function* () {
    const different = new TextDecoder().decode(controlFrame('Drained')).replace(operation, '2'.repeat(32))
    yield new TextEncoder().encode(different)
  }
  expect((await (await f.launch()).retire()).kindOfRetirement).toBe('Quarantined')
  expect(f.snapshot().unresolved).toEqual([{ scope, launchId: operation }])
})

test('failure to commit native retirement leaves the scope held', async () => {
  const f = await fixture()
  const owner = await f.launch()
  f.refuseCommit()
  expect((await owner.retire()).kindOfRetirement).toBe('Quarantined')
  expect(f.actions).toEqual(['forwarding stopped', 'control sent', 'closed'])
  expect(f.snapshot().unresolved).toContainEqual({ scope, launchId: operation })
})

test('unexpected scope is disconnected and login never reaches the status worker', async () => {
  const f = await fixture()
  const launch = async () => { throw new Error('Unexpected launch') }
  await expect(launchVerifiedWindowsStatus({ ...grant, binding: { ...grant.binding, kind: 'login' } },
    new AbortController().signal, launch)).rejects.toThrow('empty status scope')
  const swapped = { ...f.connection, grant: { ...grant, stagedProfilePath: 'C:\\other-profile' } }
  await expect(launchVerifiedWindowsStatus(grant, new AbortController().signal, async () => { await f.nativeLaunch(); return swapped }))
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
    authorizeStatus: () => grant,
    launchStatus: f.nativeLaunch,
  })
  for (const kind of ['login', 'turn'] as const) {
    expect(capability.permits('muse', kind)).toBe(false)
  }
  const result = await runWindowsNative(capability, 'muse', 'status', authority,
    new AbortController().signal, async rpc => rpc.cwd)
  expect(result).toBe(grant.binding.cwd)
  expect(f.snapshot().unresolved).toEqual([])
})
