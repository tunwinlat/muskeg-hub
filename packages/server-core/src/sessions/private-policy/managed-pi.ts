import { createHash } from 'node:crypto'
import { getLlmConnection } from '@craft-agent/shared/config'
import { getManagedConnectionEpoch, managedConnectionAuthorityFingerprint, readWorkspaceRecoveryRegistrations } from '@craft-agent/shared/config/storage'
import { getCredentialManager, getLlmCredentialRevision } from '@craft-agent/shared/credentials'
import { getModels } from '@earendil-works/pi-ai/compat'
import type { RequestContext } from '../../transport/types'
import { AttachmentConsentStore, type ConsentBinding } from './attachment-consent'

export const PRIVATE_POLICY_VERSION = 'private-policy-v1'
/** Keep closed until foreground admission and all output boundaries are verified together. */
export const STANDARD_PRIVATE_ADMISSION_READY = false
/** Offline synthetic runs are not installed release qualification. */
export function managedPiHostSupport(platform: NodeJS.Platform): 'supported' | 'unsupported' {
  return platform === 'linux' ? 'supported' : 'unsupported'
}
export function managedPiHostReadiness(): { support: 'supported' | 'unsupported'; releaseQualified: boolean; ready: boolean } {
  const support = managedPiHostSupport(process.platform)
  const releaseQualified = false
  return { support, releaseQualified, ready: STANDARD_PRIVATE_ADMISSION_READY && support === 'supported' && releaseQualified }
}
export const attachmentConsent = new AttachmentConsentStore()
const workspaceGenerations = new Map<string, number>()
const attachmentGenerations = new WeakMap<AbortSignal, Map<string, number>>()

/** Shared PIN/lock revision; a lock and later unlock must not revive any provider receipt. */
export function privateConsentGeneration(signal: AbortSignal, workspaceId: string): string {
  return `${workspaceGenerations.get(workspaceId) ?? 0}:${attachmentGenerations.get(signal)?.get(workspaceId) ?? 0}`
}

export function revokeAttachmentConsent(signal: AbortSignal | undefined, workspaceId: string): void {
  if (!signal) return
  const revisions = attachmentGenerations.get(signal) ?? new Map<string, number>()
  revisions.set(workspaceId, (revisions.get(workspaceId) ?? 0) + 1)
  attachmentGenerations.set(signal, revisions)
}

/** Lock and PIN changes invalidate receipts, including after a later unlock. */
export function revokeWorkspaceConsent(workspaceId: string): void {
  workspaceGenerations.set(workspaceId, (workspaceGenerations.get(workspaceId) ?? 0) + 1)
}

/** Only a saved, direct OpenAI Pi API-key connection is eligible for this first lane. */
export function managedPiBinding(ctx: RequestContext, workspaceId: string, workspaceRoot: string, slug: string): ConsentBinding | undefined {
  const attachment = ctx.workspaceAttachment
  if (!attachment || attachment.signal.aborted || ctx.workspaceId !== workspaceId) return
  const c = getLlmConnection(slug)
  const revision = getLlmCredentialRevision(slug)
  let registration: ReturnType<typeof readWorkspaceRecoveryRegistrations>[number] | undefined
  try { registration = readWorkspaceRecoveryRegistrations().find(item => item.id === workspaceId) } catch { return }
  if (!c || c.providerType !== 'pi' || c.authType !== 'api_key' || c.piAuthProvider !== 'openai' ||
      c.baseUrl || c.customEndpoint || !c.defaultModel || revision < 0 ||
      !registration?.epoch || registration.rootPath !== workspaceRoot) return
  const modelId = c.defaultModel.startsWith('pi/') ? c.defaultModel.slice(3) : c.defaultModel
  if (!getModels('openai').some(model => model.id === modelId && model.provider === 'openai' && model.baseUrl === 'https://api.openai.com/v1')) return
  // No credential bytes enter the identity or the client response. The manager's revision tracks
  // in-process managed-key writes; external account/profile credentials are ineligible here.
  const digest = createHash('sha256').update(managedConnectionAuthorityFingerprint(c)).digest('hex')
  const root = createHash('sha256').update(workspaceRoot).digest('hex')
  return { workspaceId, providerIdentity: `pi:${slug}:${digest}`, model: c.defaultModel,
    policyVersion: PRIVATE_POLICY_VERSION,
    generation: `${root}:${registration.epoch}:${revision}:${getManagedConnectionEpoch(slug)}:${privateConsentGeneration(attachment.signal, workspaceId)}`,
    credentialClass: ctx.authenticatedByCookie ? 'cookie' : 'bearer' }
}

/** Recheck after the asynchronous credential read; never return credential material. */
export async function qualifiedManagedPi(ctx: RequestContext, workspaceId: string, workspaceRoot: string, slug: string): Promise<ConsentBinding | undefined> {
  const first = managedPiBinding(ctx, workspaceId, workspaceRoot, slug)
  if (!first) return
  const key = await getCredentialManager().getLlmApiKey(slug)
  const second = managedPiBinding(ctx, workspaceId, workspaceRoot, slug)
  if (!key || !second || JSON.stringify(first) !== JSON.stringify(second)) return
  return second
}

export function hasManagedPiConsent(ctx: RequestContext, workspaceId: string, workspaceRoot: string, slug: string, model: string): boolean {
  const attachment = ctx.workspaceAttachment
  const binding = managedPiBinding(ctx, workspaceId, workspaceRoot, slug)
  return !!attachment && !!binding && binding.model === model && attachmentConsent.has(attachment, binding)
}
