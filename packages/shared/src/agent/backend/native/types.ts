import type { AgentEvent } from '@craft-agent/core/types'
import type { WindowsDirectRuntimeGrant } from '../windows-direct/contract.ts'

export type NativeProvider = 'antigravity' | 'muse'
export type NativeAccountAction = 'status' | 'login' | 'poll' | 'cancel' | 'submitLoginCode'
export type NativeManagementAction = 'install' | 'update' | 'operationStatus' | 'cancelOperation'
// Internal server-owned authority; never deserialize this from renderer input.
export interface NativeWorkspaceAuthority {
  readonly windowsDirect?: WindowsDirectRuntimeGrant
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly attachmentId: string
  /** Host-owned revision covering protected/private policy. */
  readonly policyGeneration: string
  readonly signal: AbortSignal
  isCurrent(): boolean
}
export interface NativeSetupOptions {
  loginMode?: 'interactive' | 'device' | 'remote-antigravity'
  loginId?: string
  authorizationCode?: string
}
export interface NativeRuntimeStatus {
  kind: 'managed' | 'external' | 'missing'
  installedVersion?: string
  availableVersion?: string
  canInstall: boolean
  canUpdate: boolean
  blockedReason?: string
  operation?: {
    action: 'install' | 'update'
    phase: 'downloading' | 'verifying' | 'checking' | 'activating' | 'complete' | 'cancelled' | 'failed'
    reason?: string
  }
}
export interface NativeStatus {
  state: 'unsupported' | 'missing' | 'outdated' | 'signed-out' | 'expired' | 'connected' | 'error' | 'cancelled' | 'pending'
  models?: Array<{ id: string; name: string }>
  url?: string
  code?: string
  terminalLogin?: boolean
  remoteLogin?: 'authorization-code'
  awaitingCode?: boolean
  loginId?: string
  runtime?: NativeRuntimeStatus
}
export interface NativeTurn {
  // Internal server-owned authority; never accept this field from renderer data.
  authority?: NativeWorkspaceAuthority
  cwd: string
  model: string
  /** Internal direct-host requirement; never derived from renderer input. */
  requireConfirmedModel?: boolean
  prompt: string
  privateFolders?: readonly string[]
  sessionId?: string
  signal: AbortSignal
  onSession: (id: string) => void
  onEvent: (event: AgentEvent) => void
  permissionMode: 'safe' | 'ask' | 'allow-all' | 'guarded'
  approve: (tool: string, input: Record<string, unknown>) => Promise<boolean>
}
export interface NativeRpc {
  readonly closed?: Promise<Error>
  readonly cwd: string
  request<T = any>(method: string, params: unknown, timeoutMs?: number): Promise<T>
  notify(method: string, params: unknown): void
  onNotification(handler: (method: string, params: any) => void): void
  onRequest(handler: (method: string, params: any) => Promise<unknown>): void
}
export interface NativeAdapter {
  status(rpc: NativeRpc): Promise<NativeStatus>
  login(rpc: NativeRpc, show: (challenge: NativeStatus) => void, signal?: AbortSignal): Promise<NativeStatus>
  turn(rpc: NativeRpc, turn: NativeTurn): Promise<void>
}
