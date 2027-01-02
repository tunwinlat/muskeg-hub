import { expect, test } from 'bun:test'
import { cancelSessionProcessing, directSessionAttachment, isDirectSession } from '../direct-session-transport'

test('direct controls use the current local workspace attachment and never fall back', async () => {
  const calls: unknown[][] = []
  let state: any = { status: 'connected', mode: 'local', nativeSetupWorkspaceId: 'workspace', nativeSetupAttachment: 'attachment' }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electronAPI: {
    getTransportConnectionState: async () => state,
    cancelProcessing: async (...args: unknown[]) => { calls.push(['legacy', ...args]) },
    cancelProcessingDirect: async (...args: unknown[]) => { calls.push(['direct', ...args]) },
  } } })
  try {
    const target = { id: 'session', workspaceId: 'workspace', windowsDirectRoute: { provider: 'muse' } }
    expect(isDirectSession(target)).toBe(true)
    await cancelSessionProcessing(target, false)
    expect(calls).toEqual([['direct', 'attachment', 'session', false]])
    state = { ...state, mode: 'remote' }
    await expect(cancelSessionProcessing(target, false)).rejects.toThrow()
    state = { ...state, mode: 'local', nativeSetupWorkspaceId: 'another' }
    await expect(directSessionAttachment('workspace')).rejects.toThrow()
    expect(calls).toHaveLength(1)
    await cancelSessionProcessing({ id: 'legacy', workspaceId: 'workspace' }, false)
    expect(calls[1]).toEqual(['legacy', 'legacy', false])
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
