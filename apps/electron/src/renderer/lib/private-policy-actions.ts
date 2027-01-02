import type { PrivateMode, WorkspacePrivacyPolicy } from '../../shared/privacy-policy'

export function mayChoosePrivateMode(policy: WorkspacePrivacyPolicy | undefined, mode?: PrivateMode): boolean {
  return !!policy?.admissionAvailable && (mode !== 'strict' || policy.strictAvailable)
}

export function modeChoiceStillValid(snapshot: { workspaceId: string; attachment: string; policy: WorkspacePrivacyPolicy } | null, workspaceId: string | undefined, mode: PrivateMode, expectedAttachment: string): boolean {
  return !!snapshot && snapshot.workspaceId === workspaceId && snapshot.attachment === expectedAttachment && mayChoosePrivateMode(snapshot.policy, mode)
}

export function retryPrivateMove(move: (mode?: PrivateMode, attachment?: string, managed?: boolean) => Promise<void>, mode?: PrivateMode, attachment?: string, managed?: boolean): () => void {
  return () => { void move(mode, attachment, managed) }
}
