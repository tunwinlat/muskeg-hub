import { describe, expect, test } from 'bun:test'
import { runtimeView, type Runtime } from './native-runtime-view'

describe('native runtime capabilities', () => {
  const missing: Runtime = { kind: 'missing', canInstall: true, canUpdate: false }
  test('older hosts and unknown metadata do not enable an action', () => {
    expect(runtimeView().action).toBeUndefined()
    expect(runtimeView({ ...missing, kind: 'future' as Runtime['kind'] }).action).toBeUndefined()
  })
  test('honors host capabilities without assuming an OS or architecture', () => {
    // The same advertised capability applies to Linux, Windows, and both Mac architectures.
    for (const host of ['linux-x64', 'windows-x64', 'darwin-x64', 'darwin-arm64']) {
      expect(runtimeView(missing).action, host).toBe('install')
      expect(runtimeView({ ...missing, canInstall: false }).action, host).toBeUndefined()
    }
    expect(runtimeView({ ...missing, kind: 'external', canUpdate: true }).action).toBeUndefined()
    expect(runtimeView({ ...missing, kind: 'managed', canUpdate: true }).action).toBe('update')
    expect(runtimeView({ ...missing, blockedReason: 'unknown reason' }).action).toBeUndefined()
  })
  test('maps operation phases and hides unrecognized server reasons', () => {
    expect(runtimeView({ ...missing, operation: { action: 'install', phase: 'verifying' } }).active).toBe(true)
    expect(runtimeView({ ...missing, operation: { action: 'update', phase: 'failed', reason: 'untrusted output' } })).toEqual({ kind: 'missing', phase: 'failed', active: false, action: 'install', blocked: false })
    expect(runtimeView({ ...missing, operation: { action: 'install', phase: 'future' } }).blocked).toBe(true)
  })
})
