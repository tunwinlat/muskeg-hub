import { expect, mock, test } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { FakeWebContents, fakeHandle, silentLog } from './fakes'

let trusted = true
mock.module('@craft-agent/shared/agent/windows-direct-trust', () => ({
  readWindowsDirectApproval: () => trusted ? { approvalId: 'synthetic' } : undefined,
  isWindowsDirectTrustCurrent: () => trusted,
}))
const { RendererTransportHost } = await import('../host')

test('attached Codex validation sends a direct marker and refuses stale or untrusted work', async () => {
  const handle = fakeHandle()
  let attached = true
  handle.localInstallerWorkspace = attachment => attached && attachment === 'local' ? 'workspace' : undefined
  const calls: unknown[][] = []
  let retireDuringCall = false
  let revokeDuringCall = false
  handle.client.invokeInNativeSetupAttachment = async (...args) => { calls.push(args); if (retireDuringCall) attached = false; if (revokeDuringCall) trusted = false; return 'ok' }
  const host = new RendererTransportHost({ webContents: new FakeWebContents(1), handle, openExternal: async () => {}, vcredist: () => ({ missing: false }), log: silentLog() })
  const channel = RPC_CHANNELS.llmConnections.TEST
  try {
    expect(await host.invoke(channel, ['chatgpt-codex-native', 'local'])).toEqual({ ok: true, value: 'ok' })
    expect(calls).toEqual([['local', channel, 'chatgpt-codex-native', 'windows-direct']])
    expect(await host.invoke(RPC_CHANNELS.codex.START_OAUTH, ['local'])).toEqual({ ok: true, value: 'ok' })
    expect(calls[1]).toEqual(['local', RPC_CHANNELS.codex.START_OAUTH])
    expect((await host.invoke(channel, ['chatgpt-codex-native', 'remote'])).ok).toBe(false)
    expect((await host.invoke(channel, ['other', 'local'])).ok).toBe(false)
    Object.assign(handle, { isClientOnly: true })
    expect((await host.invoke(channel, ['chatgpt-codex-native', 'local'])).ok).toBe(false)
    Object.assign(handle, { isClientOnly: false })
    trusted = false
    expect((await host.invoke(channel, ['chatgpt-codex-native', 'local'])).ok).toBe(false)
    expect(calls).toHaveLength(2)
    trusted = true
    revokeDuringCall = true
    expect((await host.invoke(channel, ['chatgpt-codex-native', 'local'])).ok).toBe(false)
    expect(calls).toHaveLength(3)
    trusted = true
    revokeDuringCall = false
    retireDuringCall = true
    expect((await host.invoke(channel, ['chatgpt-codex-native', 'local'])).ok).toBe(false)
    expect(calls).toHaveLength(4)
    expect(await host.invoke(channel, ['ordinary-connection'])).toEqual({ ok: true, value: 'ok' })
    expect(calls).toHaveLength(4)
  } finally { await host.dispose() }
})
