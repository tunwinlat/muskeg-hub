export type WindowsDirectProvider = 'codex' | 'antigravity' | 'muse'
export type WindowsDirectOperation = 'account' | 'status' | 'login' | 'turn'

/** Transient authorization issued only by the authenticated embedded workspace host. */
export interface WindowsDirectRuntimeGrant {
  readonly provider: WindowsDirectProvider
  readonly operation: WindowsDirectOperation
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly attachmentId: string
  readonly policyGeneration: string
  /** Exact providerIdentity captured from the host advisory report. */
  readonly approvalIdentity?: string
  readonly expectedCwd?: string
  readonly expectedCwdIdentity?: string
  readonly privacy: 'public' | 'standard-private'
  readonly sessionId?: string
  readonly signal: AbortSignal
  isCurrent(): boolean
  /** Optional durable one-shot claim for an approved ephemeral Standard Private turn. */
  claimEphemeralFirstStart?(): Promise<boolean>
}
