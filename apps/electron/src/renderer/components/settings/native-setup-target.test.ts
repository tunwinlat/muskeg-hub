import { describe, expect, test } from 'bun:test'
import { isStaleNativeSetup, nativeSetupAttachment, nativeSetupTargetMatches } from './native-setup-target'

describe('native setup attachment', () => {
  const attached = { status: 'connected', nativeSetupAttachment: 'generation-1', nativeSetupWorkspaceId: 'workspace-a' }
  test('only captures a connected attachment belonging to the visible workspace', () => {
    expect(nativeSetupAttachment('workspace-a', attached)).toBe('generation-1')
    expect(nativeSetupAttachment('workspace-b', attached)).toBeUndefined()
    expect(nativeSetupAttachment(undefined, attached)).toBeUndefined()
    expect(nativeSetupAttachment('workspace-a', { ...attached, status: 'disconnected' })).toBeUndefined()
    expect(nativeSetupAttachment('workspace-a', { ...attached, nativeSetupAttachment: undefined })).toBeUndefined()
    expect(nativeSetupAttachment('workspace-a', { ...attached, nativeSetupWorkspaceId: undefined })).toBeUndefined()
    expect(nativeSetupAttachment('workspace-a', { ...attached, nativeSetupAttachment: 'generation-2' })).toBe('generation-2')
  })
  test('retires a target on reconnect even when the URL is unchanged', () => {
    const target = { workspaceId: 'workspace-a', hostUrl: 'https://example.test', attachment: 'generation-1' }
    expect(nativeSetupTargetMatches(target, 'workspace-a', target.hostUrl, 'generation-1')).toBe(true)
    expect(nativeSetupTargetMatches(target, 'workspace-a', target.hostUrl, 'generation-2')).toBe(false)
    expect(nativeSetupTargetMatches(target, 'workspace-b', target.hostUrl, 'generation-1')).toBe(false)
    expect(nativeSetupTargetMatches(target, 'workspace-a', target.hostUrl, undefined)).toBe(false)
  })
  test('recognizes coded refusals without confusing ordinary failures', () => {
    expect(isStaleNativeSetup(Object.assign(new Error('stale'), { code: 'STALE_WORKSPACE_ATTACHMENT' }))).toBe(true)
    expect(isStaleNativeSetup(new Error('network'))).toBe(false)
    expect(isStaleNativeSetup(null)).toBe(false)
  })
})
