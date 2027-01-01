import { describe, expect, test } from 'bun:test'
import type { NativeRuntimeStatus } from '@craft-agent/shared/agent/native'
import { canRefreshNativeStatus, mergeSetupReply, runtimeView, showRuntimeKind } from './native-runtime-view'

describe('native runtime capabilities', () => {
  const missing: NativeRuntimeStatus = { kind: 'missing', canInstall: true, canUpdate: false }
  test('does not claim an unsupported host has no installation', () => {
    expect(showRuntimeKind()).toBe(false)
    expect(showRuntimeKind({ state: 'unsupported', runtime: missing })).toBe(false)
    for (const blockedReason of ['unsupported-isolation', 'unsupported-artifact']) {
      expect(showRuntimeKind({ state: 'error', runtime: { ...missing, blockedReason } })).toBe(false)
      expect(canRefreshNativeStatus({ state: 'unsupported', runtime: { ...missing, blockedReason } })).toBe(blockedReason !== 'unsupported-artifact')
    }
    expect(showRuntimeKind({ state: 'missing', runtime: missing })).toBe(true)
    expect(canRefreshNativeStatus({ state: 'error', runtime: { ...missing, blockedReason: 'runtime-busy' } })).toBe(true)
    expect(canRefreshNativeStatus({ state: 'connected', runtime: { ...missing, blockedReason: 'unsupported-artifact' } })).toBe(true)
    expect(canRefreshNativeStatus({ state: 'unsupported' })).toBe(true)
  })
  test('older hosts and unknown metadata do not enable an action', () => {
    expect(runtimeView().action).toBeUndefined()
    expect(runtimeView({ ...missing, kind: 'future' as NativeRuntimeStatus['kind'] }).action).toBeUndefined()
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
    expect(runtimeView({ ...missing, operation: { action: 'install', phase: 'future' as NonNullable<NativeRuntimeStatus['operation']>['phase'] } }).blocked).toBe(true)
  })
  test('keeps management state separate and preserves terminal outcome across status and login', () => {
    const base = { state: 'signed-out' as const, runtime: missing }
    const complete: NativeRuntimeStatus = { ...missing, kind: 'managed', installedVersion: '2', operation: { action: 'install', phase: 'complete' } }
    const operation = mergeSetupReply(base, { state: 'pending', runtime: complete }, 'operationStatus')
    expect(operation.state).toBe('signed-out')
    const refreshed = mergeSetupReply(operation, { state: 'connected', models: [{ id: 'm', name: 'Model' }], runtime: { ...complete, operation: undefined } }, 'status')
    expect(refreshed.runtime?.operation?.phase).toBe('complete')
    expect(mergeSetupReply(refreshed, { state: 'pending' }, 'login').runtime).toEqual(refreshed.runtime)
    const failed: NativeRuntimeStatus = { ...complete, installedVersion: '1', operation: { action: 'update', phase: 'failed' } }
    const failure = mergeSetupReply(base, { state: 'error', runtime: failed }, 'operationStatus')
    const recovered = mergeSetupReply(failure, { state: 'signed-out', runtime: { ...failed, operation: undefined } }, 'status')
    expect(recovered.runtime?.installedVersion).toBe('1')
    expect(recovered.runtime?.operation?.phase).toBe('failed')
    expect(mergeSetupReply(failure, { state: 'unsupported' }, 'operationStatus').state).toBe('error')
  })
})
