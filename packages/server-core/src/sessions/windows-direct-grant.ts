import type { WindowsDirectProvider, WindowsDirectRuntimeGrant } from '@craft-agent/shared/agent/windows-direct'

/** Individual routes still require a live local attachment and exact provider approval. */
export const WINDOWS_DIRECT_SERVER_ADMISSION_READY = true
export function isWindowsDirectPublicReady(provider: unknown): boolean {
  return WINDOWS_DIRECT_SERVER_ADMISSION_READY && (provider === 'codex' || provider === 'muse' || provider === 'antigravity')
}

/** Server-owned state only. Revisions must advance on managed change-and-revert. */
export type DirectTurnSnapshot = Readonly<{
  provider: WindowsDirectProvider
  workspaceId: string
  workspaceRoot: string
  attachmentId: string
  sessionId: string
  connectionSlug: string
  model: string
  cwd: string
  cwdIdentity: string
  registrationEpoch: string
  connectionEpoch: string
  accountRevision: string
  connectionFingerprint: string
  approvalIdentity: string
  policyGeneration: string
  turnGeneration: number
  signal: AbortSignal
}>

/** Capture a single foreground turn; any observed mismatch permanently revokes it. */
export function captureDirectTurnGrant(readCurrent: () => DirectTurnSnapshot | undefined,
  privateMuse?: { claimStandardFirstStart: () => Promise<boolean> }): WindowsDirectRuntimeGrant {
  const initial = readCurrent()
  if (!initial || initial.signal.aborted || !initial.workspaceId || !initial.workspaceRoot || !initial.attachmentId ||
      !initial.sessionId || !initial.connectionSlug || !initial.model || !initial.cwd || !initial.cwdIdentity || !initial.registrationEpoch ||
      !initial.connectionEpoch || !initial.accountRevision || !initial.connectionFingerprint || !initial.approvalIdentity || !initial.policyGeneration) {
    throw new Error('Windows direct turn authority unavailable')
  }
  const identity = Object.freeze({ ...initial })
  let revoked = false
  const isCurrent = () => {
    if (revoked || identity.signal.aborted) return false
    try {
      const now = readCurrent()
      if (!now || now.signal.aborted || (Object.keys(identity) as Array<keyof DirectTurnSnapshot>)
        .some(key => now[key] !== identity[key])) revoked = true
    } catch { revoked = true }
    return !revoked
  }
  if (privateMuse && identity.provider !== 'muse' && identity.provider !== 'codex' && identity.provider !== 'antigravity') throw new Error('Private direct runtime authority unavailable')
  let claimed = false
  const claimStandardFirstStart = privateMuse && (async () => {
    if (claimed || !isCurrent()) return false
    claimed = true
    try { return await privateMuse.claimStandardFirstStart() && isCurrent() } catch { return false }
  })
  return Object.freeze({ provider: identity.provider, operation: 'turn', privacy: privateMuse ? 'standard-private' : 'public',
    workspaceId: identity.workspaceId, workspaceRoot: identity.workspaceRoot, attachmentId: identity.attachmentId,
    sessionId: identity.sessionId, policyGeneration: identity.policyGeneration, approvalIdentity: identity.approvalIdentity,
    expectedCwd: identity.cwd, expectedCwdIdentity: identity.cwdIdentity,
    signal: identity.signal, isCurrent, ...(claimStandardFirstStart && { claimStandardFirstStart }) })
}
