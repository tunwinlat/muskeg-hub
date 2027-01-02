import { expect, test } from 'bun:test'
import { PRIVACY_CHANNELS } from '../../shared/privacy-policy'
import { invokeAttachedNativeSetup, needsNativeSetupAttachment } from '../native-setup-attachment'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'

test('privacy calls require an attachment and strip only the local witness', async () => {
  const calls: unknown[][] = []
  const client = { invokeInNativeSetupAttachment: async (...args: unknown[]) => { calls.push(args); return 'ok' } }
  for (const [channel, args] of [
    [PRIVACY_CHANNELS.get, ['w']],
    [PRIVACY_CHANNELS.setDefault, ['w', 'standard']],
    [PRIVACY_CHANNELS.acknowledge, ['w', 'p', 'v', 'offer']],
  ] as const) {
    expect(needsNativeSetupAttachment(channel, [])).toBe(true)
    await expect(invokeAttachedNativeSetup(client, channel, ['', ...args])).rejects.toBeDefined()
    await expect(invokeAttachedNativeSetup(client, channel, ['witness', ...args])).resolves.toBe('ok')
    expect(calls.pop()).toEqual(['witness', channel, ...args])
  }
})

test('an explicit Private move uses the attached transport and rejects an absent witness', async () => {
  const calls: unknown[][] = []
  const client = { invokeInNativeSetupAttachment: async (...args: unknown[]) => { calls.push(args) } }
  const command = { type: 'setPrivate', isPrivate: true, privacyMode: 'strict' }
  expect(needsNativeSetupAttachment(RPC_CHANNELS.sessions.COMMAND, ['attachment', 's', command])).toBe(true)
  await expect(invokeAttachedNativeSetup(client, RPC_CHANNELS.sessions.COMMAND, ['', 's', command])).rejects.toBeDefined()
  await invokeAttachedNativeSetup(client, RPC_CHANNELS.sessions.COMMAND, ['attachment', 's', command])
  expect(calls).toEqual([['attachment', RPC_CHANNELS.sessions.COMMAND, 's', command]])
})

test('policy-protected creation cannot queue or create a regular session', async () => {
  const calls: unknown[][] = []
  const client = { invokeInNativeSetupAttachment: async (...args: unknown[]) => { calls.push(args) } }
  expect(needsNativeSetupAttachment(RPC_CHANNELS.sessions.CREATE, ['a', 'w', { isPrivate: true }])).toBe(true)
  await expect(invokeAttachedNativeSetup(client, RPC_CHANNELS.sessions.CREATE, ['a', 'w', {}])).rejects.toBeDefined()
  await invokeAttachedNativeSetup(client, RPC_CHANNELS.sessions.CREATE, ['a', 'w', { isPrivate: true, privacyMode: 'standard' }])
  expect(calls).toEqual([['a', RPC_CHANNELS.sessions.CREATE, 'w', { isPrivate: true, privacyMode: 'standard' }]])
})
