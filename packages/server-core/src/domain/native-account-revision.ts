import type { WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct'
import { isWindowsNativeLoginBusy } from '@craft-agent/shared/agent/native'
import { isWindowsDirectCodexAccountBusy } from '@craft-agent/shared/agent/codex'

// Per-process witness for app-managed account mutations. Direct grants never survive restart.
const revisions = new Map<WindowsDirectProvider, number>()

export function nativeAccountRevision(provider: WindowsDirectProvider): string {
  return String(revisions.get(provider) ?? 0)
}

/** A live or still-draining managed vendor login cannot authorize new direct work. */
export function nativeAccountBusy(provider: WindowsDirectProvider): boolean {
  return process.platform === 'win32' && (provider === 'codex'
    ? isWindowsDirectCodexAccountBusy() : isWindowsNativeLoginBusy(provider))
}

export type NativeAccountSnapshot = { provider: WindowsDirectProvider; revision: string; busy: boolean }
export function captureNativeAccount(provider: unknown): NativeAccountSnapshot | undefined {
  if (provider !== 'codex' && provider !== 'muse' && provider !== 'antigravity') return
  return { provider, revision: nativeAccountRevision(provider), busy: nativeAccountBusy(provider) }
}

/** Advance before an authorized account operation can change provider profile state. */
export function beginNativeAccountMutation(provider: WindowsDirectProvider): void {
  revisions.set(provider, (revisions.get(provider) ?? 0) + 1)
}
