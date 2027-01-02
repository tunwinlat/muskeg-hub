import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { getLlmConnection, NATIVE_CODEX_MODEL_ID } from '@craft-agent/shared/config'
import { getManagedConnectionEpoch, managedConnectionAuthorityFingerprint } from '@craft-agent/shared/config/storage'
import { windowsDirectProviderReport } from '@craft-agent/shared/agent/windows-direct'
import { readWindowsDirectApproval, isWindowsDirectApprovalIdentityCurrent, isWindowsDirectTrustCurrent } from '@craft-agent/shared/agent/windows-direct-trust'
import type { RequestContext } from '../../transport'
import type { LocalNativeWorkspaceAuthority } from '../../domain/native-workspace-authority'
import type { ConsentBinding } from './attachment-consent'
import { privateConsentGeneration } from './managed-pi'
import { nativeAccountBusy, nativeAccountRevision } from '../../domain/native-account-revision'
import type { WindowsDirectProvider } from '@craft-agent/shared/agent/windows-direct'
import { standardDirectAdmissionReady } from './standard-direct-readiness'
export { standardDirectAdmissionReady, WINDOWS_STANDARD_MUSE_ADMISSION_READY } from './standard-direct-readiness'

export const DIRECT_VISIBILITY_POLICY_VERSION = 'direct-visibility-v1'

/** A mutable provider default cannot identify the model covered by a Standard receipt. */
export function standardDirectModelEligible(provider: WindowsDirectProvider, model: string): boolean {
  return !!model && !(provider === 'codex' && model === NATIVE_CODEX_MODEL_ID)
}

export function directConsentBinding(ctx: RequestContext, scope: LocalNativeWorkspaceAuthority | undefined,
  workspaceId: string, workspaceRoot: string, slug: string, model: string,
  provider: WindowsDirectProvider): ConsentBinding | undefined {
  const attachment = ctx.workspaceAttachment
  if (!standardDirectAdmissionReady(provider) || !standardDirectModelEligible(provider, model) || process.platform !== 'win32' || nativeAccountBusy(provider) || !scope || !scope.isCurrent() || !attachment || attachment.signal.aborted ||
      ctx.workspaceId !== workspaceId || scope.workspaceId !== workspaceId || scope.attachmentId !== attachment.id ||
      scope.signal !== attachment.signal || resolve(scope.workspaceRoot) !== resolve(workspaceRoot)) return
  const connection = getLlmConnection(slug)
  const approval = readWindowsDirectApproval(provider)
  if (!connection || connection.providerType !== provider || !model || !approval ||
      !(connection.models ?? []).some(m => (typeof m === 'string' ? m : m.id) === model) ||
      !isWindowsDirectApprovalIdentityCurrent(provider, `${provider}:${approval.approvalId}`) ||
      !isWindowsDirectTrustCurrent(provider, approval)) return
  const fingerprint = createHash('sha256').update(managedConnectionAuthorityFingerprint(connection)).digest('hex')
  return { workspaceId, providerIdentity: `windows-${provider}:${slug}:${fingerprint}:${approval.approvalId}`, model,
    policyVersion: DIRECT_VISIBILITY_POLICY_VERSION, credentialClass: 'embedded',
    // Disclosure consent is independent of the runtime private-folder scope: publishing this
    // session rotates that scope, but does not change the disclosed direct CLI capability.
    generation: JSON.stringify([scope.registrationEpoch, getManagedConnectionEpoch(slug), nativeAccountRevision(provider),
      privateConsentGeneration(attachment.signal, workspaceId)]) }
}

export function museConsentBinding(ctx: RequestContext, scope: LocalNativeWorkspaceAuthority | undefined,
  workspaceId: string, workspaceRoot: string, slug: string, model: string): ConsentBinding | undefined {
  return directConsentBinding(ctx, scope, workspaceId, workspaceRoot, slug, model, 'muse')
}

/** Report is advisory; the same binding and host approval must survive the await. */
export async function qualifiedDirectConsent(ctx: RequestContext, scope: LocalNativeWorkspaceAuthority | undefined,
  workspaceId: string, workspaceRoot: string, slug: string, model: string,
  provider: WindowsDirectProvider): Promise<ConsentBinding | undefined> {
  const first = directConsentBinding(ctx, scope, workspaceId, workspaceRoot, slug, model, provider)
  if (!first) return
  const report = await windowsDirectProviderReport(provider, 'standard-private')
  const approval = readWindowsDirectApproval(provider)
  const current = directConsentBinding(ctx, scope, workspaceId, workspaceRoot, slug, model, provider)
  if (report.availability !== 'limited' || !approval || report.providerIdentity !== `${provider}:${approval.approvalId}` ||
      !current || JSON.stringify(first) !== JSON.stringify(current)) return
  return current
}

export async function qualifiedMuseConsent(ctx: RequestContext, scope: LocalNativeWorkspaceAuthority | undefined,
  workspaceId: string, workspaceRoot: string, slug: string, model: string): Promise<ConsentBinding | undefined> {
  return qualifiedDirectConsent(ctx, scope, workspaceId, workspaceRoot, slug, model, 'muse')
}
