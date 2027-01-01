import { describe, expect, test } from 'bun:test'
import { createGitBashGuard } from './git-bash-guard'

const state = (mode: 'local' | 'remote', attachment = 'one') => ({ mode, status: 'connected', url: 'ws://example.test', nativeSetupWorkspaceId: 'workspace', nativeSetupAttachment: attachment, attempt: 0, updatedAt: 0 } as const)
const missing = { platform: 'win32', found: false, path: null } as const
const found = { platform: 'win32', found: true, path: 'C:\\Git\\bin\\bash.exe' } as const

describe('Claude Git Bash host guard', () => {
  test('local Windows offers remediation and permits continuation after recheck', async () => {
    let status = missing as typeof missing | typeof found
    const guard = createGitBashGuard({ getTransportConnectionState: async () => state('local'), checkGitBash: async () => status } as any, false, () => 'workspace')
    expect(await guard.probe()).toMatchObject({ kind: 'missing', status: missing })
    status = found
    expect(await guard.probe()).toMatchObject({ kind: 'ready' })
  })
  test('does not use the local desktop probe for a remote workspace on either client OS', async () => {
    let checks = 0
    const api = { getTransportConnectionState: async () => state('remote'), checkGitBash: async () => { checks++; return missing } }
    // Transport routing, not the client platform, identifies the host for this RPC.
    expect(await createGitBashGuard(api as any, false, () => 'workspace').probe()).toMatchObject({ kind: 'remote' })
    expect(await createGitBashGuard(api as any, true, () => 'workspace').probe()).toMatchObject({ kind: 'remote' })
    expect(checks).toBe(0)
  })
  test('local Linux has no Git Bash prerequisite', async () => {
    const api = { getTransportConnectionState: async () => state('local'), checkGitBash: async () => ({ platform: 'linux', found: true, path: null }) }
    expect(await createGitBashGuard(api as any, false, () => 'workspace').probe()).toMatchObject({ kind: 'ready' })
  })
  test('does not probe without the selected workspace and its exact attachment', async () => {
    let current: any = { ...state('local'), nativeSetupAttachment: undefined }
    let workspace: string | undefined = 'workspace'
    let checks = 0
    const guard = createGitBashGuard({ getTransportConnectionState: async () => current, checkGitBash: async () => { checks++; return missing } } as any, false, () => workspace)
    expect(await guard.probe()).toMatchObject({ kind: 'unconfirmed' })
    current = { ...state('local'), nativeSetupWorkspaceId: 'other' }
    expect(await guard.probe()).toMatchObject({ kind: 'unconfirmed' })
    current = state('local')
    workspace = undefined
    expect(await guard.probe()).toMatchObject({ kind: 'unconfirmed' })
    expect(checks).toBe(0)
  })
  test('rejects a reply after a workspace switch or explicit cancellation', async () => {
    let current = state('local', 'one')
    let response = Promise.withResolvers<typeof missing>()
    const guard = createGitBashGuard({ getTransportConnectionState: async () => current, checkGitBash: () => response.promise } as any, false, () => 'workspace')
    let pending = guard.probe()
    await Promise.resolve()
    current = state('local', 'two')
    response.resolve(missing)
    expect(await pending).toEqual({ kind: 'stale' })
    response = Promise.withResolvers<typeof missing>()
    pending = guard.probe()
    await Promise.resolve()
    guard.invalidate()
    response.resolve(missing)
    expect(await pending).toEqual({ kind: 'stale' })
  })
  test('rejects a delayed local check when the selected workspace changes before its reply', async () => {
    let selected = 'workspace'
    const response = Promise.withResolvers<typeof missing>()
    const guard = createGitBashGuard({ getTransportConnectionState: async () => state('local'), checkGitBash: () => response.promise } as any, false, () => selected)
    const pending = guard.probe()
    await Promise.resolve()
    selected = 'another-workspace'
    response.resolve(missing)
    expect(await pending).toEqual({ kind: 'stale' })
  })
})
