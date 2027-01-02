import { expect, test } from 'bun:test'
import { StatusRecoveryGate, type TrustedStatusRecoveryHost } from './status-recovery.ts'
import type { StatusBinding, StatusScope } from './owned-status.ts'

const scope: StatusScope = { provider: 'muse', workspaceId: 'workspace', profileId: 'profile' }
const binding: StatusBinding = { provider: 'muse', workspace: 'fresh-path', profile: 'fresh-profile', attachment: 'a', operation: 'new' }
const launchId = 'a'.repeat(32)

for (const status of ['Active', 'Quarantined', 'Unknown'] as const) {
  test(`${status} recovery retains scope while allowing unrelated work`, async () => {
    const gate = new StatusRecoveryGate(), calls: string[] = []
    const host: TrustedStatusRecoveryHost = {
      async readVerifiedSnapshot() { return [{ scope, workspaceId: 'workspace', launchId }] },
      async inspect(workspace, launch) { calls.push(`${workspace}:${launch}`); return status },
    }
    expect(gate.reserve(scope, binding, () => true)).toBeUndefined()
    expect(await gate.recover(host)).toBe(true)
    expect(calls).toEqual([`workspace:${launchId}`])
    expect(gate.reserve(scope, binding, () => true)).toBeUndefined()
    expect(gate.reserve({ ...scope, profileId: 'other' }, binding, () => true)).toBeDefined()
    expect(await gate.recover(host)).toBe(false)
  })
}

test('failed, incomplete or malformed registry and inspection fail closed', async () => {
  const hosts: TrustedStatusRecoveryHost[] = [
    { async readVerifiedSnapshot() { throw new Error('offline') }, async inspect() { return 'Unknown' } },
    { async readVerifiedSnapshot() { return [{ scope, workspaceId: 'other', launchId }] }, async inspect() { return 'Active' } },
    { async readVerifiedSnapshot() { return [{ scope, workspaceId: 'workspace', launchId }] }, async inspect() { throw new Error('offline') } },
    { async readVerifiedSnapshot() { return Array.from({ length: 257 }, () => ({ scope, workspaceId: 'workspace', launchId })) }, async inspect() { return 'Active' } },
  ]
  for (const host of hosts) {
    const gate = new StatusRecoveryGate()
    expect(await gate.recover(host)).toBe(false)
    expect(gate.reserve({ ...scope, profileId: 'other' }, binding, () => true)).toBeUndefined()
  }
})

test('empty verified snapshot permits a fresh reservation but rejects stale attachment', async () => {
  const gate = new StatusRecoveryGate()
  expect(await gate.recover({ async readVerifiedSnapshot() { return [] }, async inspect() { throw new Error('unexpected') } })).toBe(true)
  expect(gate.reserve(scope, binding, () => false)).toBeUndefined()
  expect(gate.reserve(scope, binding, () => true)).toBeDefined()
  expect(gate.reserve(scope, binding, () => true)).toBeUndefined()
})

test('concurrent recovery and admission stay closed until inspection completes', async () => {
  const gate = new StatusRecoveryGate()
  let finish!: (value: 'Active') => void
  let entered!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const pending = gate.recover({
    async readVerifiedSnapshot() { return [{ scope, workspaceId: 'workspace', launchId }] },
    inspect() { entered(); return new Promise(resolve => { finish = resolve }) },
  })
  await waiting
  expect(await gate.recover({ async readVerifiedSnapshot() { return [] }, async inspect() { return 'Unknown' } })).toBe(false)
  expect(gate.reserve({ ...scope, profileId: 'other' }, binding, () => true)).toBeUndefined()
  finish('Active')
  expect(await pending).toBe(true)
  expect(gate.reserve(scope, binding, () => true)).toBeUndefined()
})
