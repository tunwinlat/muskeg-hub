import type { PrivateMode, WorkspacePrivacyPolicy } from '../../shared/privacy-policy'

export function mayChoosePrivateMode(policy: WorkspacePrivacyPolicy | undefined, mode?: PrivateMode): boolean {
  return !!policy?.admissionAvailable && (mode !== 'strict' || policy.strictAvailable)
}

/** Older servers do not attest that the workspace preference is unset. */
export function mayUseLegacyPrivateFallback(policy: WorkspacePrivacyPolicy | undefined): boolean {
  return !!policy && !policy.admissionAvailable && policy.legacyPrivateFallbackAvailable === true
}

/** A refresh or PIN retry must not silently switch a previously selected default. */
export function defaultPreferenceStillValid(policy: WorkspacePrivacyPolicy | undefined, expected: PrivateMode | undefined): boolean {
  return !!policy && (expected === undefined || policy.defaultPrivateMode === expected)
}

export function modeChoiceStillValid(snapshot: { workspaceId: string; attachment: string; policy: WorkspacePrivacyPolicy } | null, workspaceId: string | undefined, mode: PrivateMode, expectedAttachment: string): boolean {
  return !!snapshot && snapshot.workspaceId === workspaceId && snapshot.attachment === expectedAttachment && mayChoosePrivateMode(snapshot.policy, mode)
}

export function retryPrivateMove(move: (mode?: PrivateMode, attachment?: string, managed?: boolean, expectedDefault?: PrivateMode) => Promise<void>, mode?: PrivateMode, attachment?: string, managed?: boolean, expectedDefault?: PrivateMode): () => void {
  return () => { void move(mode, attachment, managed, expectedDefault) }
}
