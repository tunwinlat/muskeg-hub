import type { NativeRuntimeStatus, NativeStatus } from '@craft-agent/shared/agent/native'
import type { ElectronAPI } from '../../../shared/types'

export type SetupAction = Parameters<ElectronAPI['setupNativeAgent']>[1]

export function mergeSetupReply(current: NativeStatus | undefined, result: NativeStatus, action: SetupAction): NativeStatus {
  if (['install', 'update', 'operationStatus', 'cancelOperation'].includes(action)) {
    if (!result.runtime) return { ...(current ?? { state: 'error' }), state: 'error', runtime: current?.runtime && { ...current.runtime, operation: undefined } }
    return { ...(current ?? { state: 'missing' }), runtime: result.runtime }
  }
  const previousOperation = current?.runtime?.operation
  const keepTerminal = action === 'status' && previousOperation && !runtimeView(current?.runtime).active
  const nextRuntime = result.runtime ?? current?.runtime
  return { ...result, runtime: keepTerminal && nextRuntime
    ? { ...nextRuntime, operation: nextRuntime.operation ?? previousOperation }
    : nextRuntime }
}

const phases = ['downloading', 'verifying', 'checking', 'activating', 'complete', 'cancelled', 'failed'] as const
type Phase = typeof phases[number]

/** Treat absent or unrecognized host data conservatively, without displaying server output. */
export function runtimeView(runtime?: NativeRuntimeStatus): {
  kind: 'managed' | 'external' | 'missing' | 'unknown'
  phase?: Phase
  active: boolean
  blocked: boolean
  action?: 'install' | 'update'
} {
  const kind = runtime && ['managed', 'external', 'missing'].includes(runtime.kind) ? runtime.kind : 'unknown'
  const rawPhase = runtime?.operation?.phase
  const phase = phases.find(value => value === rawPhase)
  const active = !!rawPhase && (!phase || ['downloading', 'verifying', 'checking', 'activating'].includes(phase))
  const action = !active && !runtime?.blockedReason && kind === 'missing' && runtime?.canInstall === true ? 'install'
    : !active && !runtime?.blockedReason && kind === 'managed' && runtime?.canUpdate === true ? 'update' : undefined
  return { kind, phase, active, action, blocked: !runtime || !!runtime.blockedReason || (!!rawPhase && !phase) }
}

/** Unsupported hosts cannot establish whether an executable is usable or absent. */
export function showRuntimeKind(status?: NativeStatus): boolean {
  if (!status?.runtime) return false
  return status.state !== 'unsupported' && !['unsupported-isolation', 'unsupported-artifact'].includes(status.runtime.blockedReason ?? '')
}

/** A missing platform artifact cannot be fixed by retrying a status probe. */
export function canRefreshNativeStatus(status?: NativeStatus): boolean {
  return status?.state !== 'unsupported' || status.runtime?.blockedReason !== 'unsupported-artifact'
}
