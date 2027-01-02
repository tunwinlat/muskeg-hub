import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { getLlmConnection } from '@craft-agent/shared/config'
import { getManagedConnectionEpoch, managedConnectionAuthorityFingerprint } from '@craft-agent/shared/config/storage'
import { windowsDirectProviderReport } from '@craft-agent/shared/agent/windows-direct'
import { readWindowsDirectApproval, isWindowsDirectApprovalIdentityCurrent, isWindowsDirectTrustCurrent } from '@craft-agent/shared/agent/windows-direct-trust'
import type { RequestContext } from '../../transport'
import type { LocalNativeWorkspaceAuthority } from '../../domain/native-workspace-authority'
import type { ConsentBinding } from './attachment-consent'
import { PRIVATE_POLICY_VERSION, privateConsentGeneration } from './managed-pi'
import { nativeAccountBusy, nativeAccountRevision } from '../../domain/native-account-revision'

/** Separate from managed Pi; each request still verifies its host, receipt and durable ledger. */
export const WINDOWS_STANDARD_MUSE_ADMISSION_READY = true

export function museConsentBinding(ctx: RequestContext, scope: LocalNativeWorkspaceAuthority | undefined,
  workspaceId: string, workspaceRoot: string, slug: string, model: string): ConsentBinding | undefined {
  const attachment = ctx.workspaceAttachment
  if (process.platform !== 'win32' || nativeAccountBusy('muse') || !scope || !scope.isCurrent() || !attachment || attachment.signal.aborted ||
      ctx.workspaceId !== workspaceId || scope.workspaceId !== workspaceId || scope.attachmentId !== attachment.id ||
      scope.signal !== attachment.signal || resolve(scope.workspaceRoot) !== resolve(workspaceRoot)) return
  const connection = getLlmConnection(slug)
  const approval = readWindowsDirectApproval('muse')
  if (!connection || connection.providerType !== 'muse' || !model || !approval ||
      !(connection.models ?? []).some(m => (typeof m === 'string' ? m : m.id) === model) ||
      !isWindowsDirectApprovalIdentityCurrent('muse', `muse:${approval.approvalId}`) ||
      !isWindowsDirectTrustCurrent('muse', approval)) return
  const fingerprint = createHash('sha256').update(managedConnectionAuthorityFingerprint(connection)).digest('hex')
  return { workspaceId, providerIdentity: `windows-muse:${slug}:${fingerprint}:${approval.approvalId}`, model,
    policyVersion: PRIVATE_POLICY_VERSION, credentialClass: 'embedded',
    // Disclosure consent is independent of the runtime private-folder scope: publishing this
    // session rotates that scope, but does not change the disclosed direct CLI capability.
    generation: JSON.stringify([scope.registrationEpoch, getManagedConnectionEpoch(slug), nativeAccountRevision('muse'),
      privateConsentGeneration(attachment.signal, workspaceId)]) }
}

/** Report is advisory; the same binding and host approval must survive the await. */
export async function qualifiedMuseConsent(ctx: RequestContext, scope: LocalNativeWorkspaceAuthority | undefined,
  workspaceId: string, workspaceRoot: string, slug: string, model: string): Promise<ConsentBinding | undefined> {
  const first = museConsentBinding(ctx, scope, workspaceId, workspaceRoot, slug, model)
  if (!first) return
  const report = await windowsDirectProviderReport('muse', 'standard-private')
  const approval = readWindowsDirectApproval('muse')
  const current = museConsentBinding(ctx, scope, workspaceId, workspaceRoot, slug, model)
  if (report.availability !== 'limited' || !approval || report.providerIdentity !== `muse:${approval.approvalId}` ||
      !current || JSON.stringify(first) !== JSON.stringify(current)) return
  return current
}
