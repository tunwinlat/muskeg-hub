import type { WorkspacePrivacyPolicy } from '../../../shared/privacy-policy'

/** Reject incomplete Private policy; discard malformed optional desktop capabilities independently. */
export function parsePrivacyPolicy(value: unknown): WorkspacePrivacyPolicy | undefined {
  if (!value || typeof value !== 'object') return
  const p = value as Record<string, unknown>
  if (p.legacyPrivateFallbackAvailable !== undefined && typeof p.legacyPrivateFallbackAvailable !== 'boolean') return
  if (p.legacyPrivateFallbackAvailable === true && (p.admissionAvailable !== false || p.defaultPrivateMode !== 'standard')) return
  const windowsDirect = (() => {
    if (p.windowsDirect === undefined) return undefined
    if (!Array.isArray(p.windowsDirect)) return
    const identities = new Set<string>()
    for (const raw of p.windowsDirect) {
      if (!raw || typeof raw !== 'object') return
      const row = raw as Record<string, unknown>
      if (typeof row.connectionSlug !== 'string' || !row.connectionSlug || typeof row.model !== 'string' || !row.model ||
          !['codex', 'muse', 'antigravity'].includes(row.provider as string) ||
          !['unsupported', 'limited'].includes(row.availability as string) || row.providerHistory !== true || row.outsideWorkspace !== true ||
          typeof row.canCreatePublic !== 'boolean' || typeof row.canCreateStandard !== 'boolean' ||
          (row.availability !== 'limited' && (row.canCreatePublic || row.canCreateStandard)) ||
          (row.acknowledged !== undefined && typeof row.acknowledged !== 'boolean') ||
          (row.acknowledgementToken !== undefined && (typeof row.acknowledgementToken !== 'string' || !row.acknowledgementToken)) ||
          ((row.acknowledged !== undefined || row.acknowledgementToken !== undefined) && row.availability !== 'limited') ||
          (row.policyVersion !== undefined && (typeof row.policyVersion !== 'string' || !row.policyVersion)) ||
          (row.consentReceiptId !== undefined && (typeof row.consentReceiptId !== 'string' || !row.consentReceiptId || row.acknowledged !== true || row.availability !== 'limited')) ||
          (row.canCreateStandard && row.acknowledged !== true) ||
          (row.reason !== undefined && typeof row.reason !== 'string')) return
      const identity = JSON.stringify([row.connectionSlug, row.provider, row.model])
      if (identities.has(identity)) return
      identities.add(identity)
    }
    return p.windowsDirect as WorkspacePrivacyPolicy['windowsDirect']
  })()
  if (p.admissionAvailable === false && p.consentScope === 'attachment' && !('providers' in p) &&
      (p.defaultPrivateMode === 'standard' || p.defaultPrivateMode === 'strict')) {
    return { admissionAvailable: false, policyVersion: typeof p.policyVersion === 'string' ? p.policyVersion : '', defaultPrivateMode: p.defaultPrivateMode, strictAvailable: false, providers: [], ...(p.legacyPrivateFallbackAvailable === true ? { legacyPrivateFallbackAvailable: true } : {}), ...(windowsDirect ? { windowsDirect } : {}) }
  }
  if ((p.admissionAvailable !== true && p.admissionAvailable !== false) || p.consentScope !== 'attachment') return
  if (typeof p.policyVersion !== 'string' || !p.policyVersion ||
      (p.defaultPrivateMode !== 'standard' && p.defaultPrivateMode !== 'strict') ||
      typeof p.strictAvailable !== 'boolean' || !Array.isArray(p.providers)) return
  const slugs = new Set<string>()
  for (const raw of p.providers) {
    if (!raw || typeof raw !== 'object') return
    const item = raw as Record<string, unknown>
    if (typeof item.connectionSlug !== 'string' || !item.connectionSlug || slugs.has(item.connectionSlug) ||
        typeof item.name !== 'string' || !item.name ||
        !['unsupported', 'limited', 'verified'].includes(item.availability as string) ||
        typeof item.providerHistory !== 'boolean' || typeof item.outsideWorkspace !== 'boolean' ||
        typeof item.acknowledged !== 'boolean' ||
        (item.model !== undefined && (typeof item.model !== 'string' || !item.model)) ||
        (item.availability === 'limited' && typeof item.model !== 'string') ||
        (item.acknowledgementToken !== undefined && (typeof item.acknowledgementToken !== 'string' || !item.acknowledgementToken))) return
    slugs.add(item.connectionSlug)
  }
  if (p.admissionAvailable === false && p.strictAvailable !== false) return
  const { windowsDirect: _ignored, ...policy } = value as WorkspacePrivacyPolicy
  return { ...policy, ...(windowsDirect ? { windowsDirect } : {}) }
}
