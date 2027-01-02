import type { WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct'

/** Direct Standard permits the disclosed local provider profile after host preflight. */
export const WINDOWS_STANDARD_MUSE_ADMISSION_READY = true
export function standardDirectAdmissionReady(provider: WindowsDirectProvider): boolean {
  return WINDOWS_STANDARD_MUSE_ADMISSION_READY && (provider === 'muse' || provider === 'codex' || provider === 'antigravity')
}
