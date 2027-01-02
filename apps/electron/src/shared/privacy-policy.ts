/** Candidate wire boundary; the server remains authoritative for every decision. */
export const PRIVACY_CHANNELS = {
  get: 'privacy:getWorkspacePolicy',
  setDefault: 'privacy:setDefaultPrivateMode',
  acknowledge: 'privacy:acknowledgeProvider',
} as const

export type PrivateMode = 'standard' | 'strict'
export interface WindowsDirectCapability {
  connectionSlug: string
  provider: 'codex' | 'muse' | 'antigravity'
  model: string
  availability: 'unsupported' | 'limited'
  providerHistory: true
  outsideWorkspace: true
  canCreatePublic: boolean
  canCreateStandard: boolean
  acknowledged?: boolean
  acknowledgementToken?: string
  /** Opaque attachment-bound witness for the current acknowledged Standard offer. */
  consentReceiptId?: string
  policyVersion?: string
  reason?: string
}
export interface PrivacyProvider {
  connectionSlug: string
  name: string
  model?: string
  availability: 'unsupported' | 'limited' | 'verified'
  providerHistory: boolean
  outsideWorkspace: boolean
  acknowledged: boolean
  acknowledgementToken?: string
}
export interface WorkspacePrivacyPolicy {
  admissionAvailable: boolean
  /** True only when no default is saved and closed-host Legacy fallback is available. */
  legacyPrivateFallbackAvailable?: boolean
  policyVersion: string
  defaultPrivateMode: PrivateMode
  strictAvailable: boolean
  providers: PrivacyProvider[]
  windowsDirect?: WindowsDirectCapability[]
}
