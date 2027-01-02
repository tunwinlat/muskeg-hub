import type { WorkspacePrivacyPolicy } from '../../../shared/privacy-policy'

/** Reject incomplete or unknown server responses; absent evidence never enables a control. */
export function parsePrivacyPolicy(value: unknown): WorkspacePrivacyPolicy | undefined {
  if (!value || typeof value !== 'object') return
  const p = value as Record<string, unknown>
  if (p.admissionAvailable === false && p.consentScope === 'attachment' && !('providers' in p) &&
      (p.defaultPrivateMode === 'standard' || p.defaultPrivateMode === 'strict')) {
    return { admissionAvailable: false, policyVersion: '', defaultPrivateMode: p.defaultPrivateMode, strictAvailable: false, providers: [] }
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
  return value as WorkspacePrivacyPolicy
}
