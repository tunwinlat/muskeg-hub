import type { WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct'

// Per-process witness for app-managed account mutations. Direct grants never survive restart.
const revisions = new Map<WindowsDirectProvider, number>()

export function nativeAccountRevision(provider: WindowsDirectProvider): string {
  return String(revisions.get(provider) ?? 0)
}

/** Advance before an authorized account operation can change provider profile state. */
export function beginNativeAccountMutation(provider: WindowsDirectProvider): void {
  revisions.set(provider, (revisions.get(provider) ?? 0) + 1)
}
