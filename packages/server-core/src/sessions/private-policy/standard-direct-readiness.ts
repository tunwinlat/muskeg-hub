import type { WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct'

/** Codex and Antigravity remain closed until their exact runtime profiles are qualified. */
export const WINDOWS_STANDARD_MUSE_ADMISSION_READY = true
export function standardDirectAdmissionReady(provider: WindowsDirectProvider): boolean {
  return WINDOWS_STANDARD_MUSE_ADMISSION_READY && (provider === 'muse' || provider === 'codex' || provider === 'antigravity')
}
