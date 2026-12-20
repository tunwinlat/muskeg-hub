export function recoveryError(error: unknown): 'generic' | 'lineage' {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'SDK_RECOVERY_UNSUPPORTED_LINEAGE' ? 'lineage' : 'generic'
}
