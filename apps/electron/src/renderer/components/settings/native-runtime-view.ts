import type { NativeManagementAction, NativeRuntimeStatus, NativeStatus } from '@craft-agent/shared/agent/native'

export type SetupAction = 'status' | 'login' | 'poll' | 'cancel' | NativeManagementAction
export type Runtime = Omit<NativeRuntimeStatus, 'operation'> & {
  operation?: { action: 'install' | 'update'; phase: string; reason?: string }
}
export type SetupStatus = NativeStatus

const phases = ['downloading', 'verifying', 'checking', 'activating', 'complete', 'cancelled', 'failed'] as const
type Phase = typeof phases[number]

/** Treat absent or unrecognized host data conservatively, without displaying server output. */
export function runtimeView(runtime?: Runtime): {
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
