/**
 * Internal authority seam for a Standard Private runtime grant.
 *
 * The reader must obtain every field from server-owned state, never an RPC payload.
 * An absent identity, capability, or consent is a refusal. This module does not
 * authenticate clients, persist consent, or enable any provider by itself.
 */
export interface PrivateGrantSnapshot {
  origin: 'embedded-desktop' | 'other'
  attachmentId: string
  attachmentActive: boolean
  workspaceId: string
  sessionId: string
  privacyMode: 'standard' | 'strict' | 'legacy' | 'public'
  userIdentity: string | undefined
  hostIdentity: string | undefined
  providerIdentity: string | undefined
  model: string | undefined
  policyVersion: string
  /** Server-owned, non-repeating revision; rotate on every relevant authority change. */
  policyGeneration: string
  availability: 'unsupported' | 'limited' | 'verified'
  /** Resolved from the server's consent store for this exact snapshot. */
  consent: {
    userIdentity: string
    hostIdentity: string
    workspaceId: string
    providerIdentity: string
    model: string
    policyVersion: string
  } | undefined
}

export interface StandardPrivateGrantAuthority {
  readonly workspaceId: string
  readonly sessionId: string
  readonly attachmentId: string
  readonly providerIdentity: string
  readonly model: string
  readonly policyGeneration: string
  /** Must be checked again at every asynchronous activation/dispatch boundary. */
  isCurrent(): boolean
}

function eligible(s: PrivateGrantSnapshot): boolean {
  const c = s.consent
  return s.origin === 'embedded-desktop' && s.attachmentActive &&
    s.privacyMode === 'standard' && s.availability !== 'unsupported' &&
    !!s.attachmentId && !!s.workspaceId && !!s.sessionId && !!s.userIdentity &&
    !!s.hostIdentity && !!s.providerIdentity && !!s.model && !!s.policyVersion &&
    !!s.policyGeneration && !!c && c.userIdentity === s.userIdentity &&
    c.hostIdentity === s.hostIdentity && c.workspaceId === s.workspaceId &&
    c.providerIdentity === s.providerIdentity && c.model === s.model &&
    c.policyVersion === s.policyVersion
}

/** Returns a revocable in-process witness, never a renderer-supplied token. */
export function authorizeStandardPrivateGrant(
  readCurrent: () => PrivateGrantSnapshot | undefined,
): StandardPrivateGrantAuthority {
  const initial = readCurrent()
  if (!initial || !eligible(initial)) throw new Error('Standard Private runtime authority unavailable')
  const { workspaceId, sessionId, attachmentId, providerIdentity, model, policyGeneration } = initial
  // eligible() establishes these values; retain only primitives to avoid a mutable snapshot.
  const userIdentity = initial.userIdentity!
  const hostIdentity = initial.hostIdentity!
  const policyVersion = initial.policyVersion
  const availability = initial.availability
  let revoked = false
  return Object.freeze({
    workspaceId, sessionId, attachmentId, providerIdentity: providerIdentity!, model: model!, policyGeneration,
    isCurrent: () => {
      if (revoked) return false
      try {
        const now = readCurrent()
        const current = !!now && eligible(now) && now.workspaceId === workspaceId && now.sessionId === sessionId &&
          now.attachmentId === attachmentId && now.userIdentity === userIdentity && now.hostIdentity === hostIdentity &&
          now.providerIdentity === providerIdentity && now.model === model && now.policyVersion === policyVersion &&
          now.policyGeneration === policyGeneration && now.availability === availability
        if (!current) revoked = true
        return current
      } catch { revoked = true; return false }
    },
  })
}
