import type { WindowsDirectCapability } from '../../../shared/privacy-policy'
import type { TransportConnectionState } from '../../../shared/types'
import { nativeSetupAttachment } from '@/components/settings/native-setup-target'
import { parsePrivacyPolicy } from '@/pages/settings/privacy-policy-client'

export async function directChatPreflight(choice: { workspaceId: string; attachment: string; mode?: 'public' | 'standard' }, row: WindowsDirectCapability, current: () => boolean, readPolicy: () => Promise<unknown>, readState: () => Promise<TransportConnectionState>): Promise<boolean> {
  if (row.availability !== 'limited' || (choice.mode === 'standard' ? row.acknowledged !== true || !row.consentReceiptId || !row.canCreateStandard : !row.canCreatePublic)) return false
  const fresh = parsePrivacyPolicy(await readPolicy())
  if (!current()) return false
  const state = await readState()
  return !!(current() && state.mode === 'local' && nativeSetupAttachment(choice.workspaceId, state) === choice.attachment && fresh?.windowsDirect?.some(candidate => candidate.connectionSlug === row.connectionSlug && candidate.provider === row.provider && candidate.model === row.model && candidate.availability === 'limited' && (choice.mode === 'standard' ? candidate.acknowledged === true && candidate.consentReceiptId === row.consentReceiptId && candidate.canCreateStandard : candidate.canCreatePublic)))
}
