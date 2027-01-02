import { useCallback } from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import i18n from 'i18next'
import { privacyPolicySnapshotAtom } from '@/atoms/privacy-policy'
import type { PrivateMode } from '../../shared/privacy-policy'
import { defaultPreferenceStillValid, mayChoosePrivateMode, mayUseLegacyPrivateFallback, modeChoiceStillValid, retryPrivateMove } from '@/lib/private-policy-actions'
import { nativeSetupAttachment } from '@/components/settings/native-setup-target'
import { parsePrivacyPolicy } from '@/pages/settings/privacy-policy-client'
import { isDirectSession } from '@/lib/direct-session-transport'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import {
  isPrivateLockedError,
  isPrivateUnlockedFor,
  privateEnabledWorkspacesAtom,
  privatePinPromptAtom,
  privateUnlockedWorkspacesAtom,
  withoutWorkspaces,
} from '@/atoms/private-sessions'

export interface PrivateMoveItem {
  id: string
  workspaceId?: string
  isPrivate?: boolean
  windowsDirectRoute?: unknown
}

/**
 * Whether the menu offers the move. Moving in needs Private sessions on for the workspace; moving
 * out needs Private unlocked in this window (#13), and the server checks its own unlock too.
 */
export function canMovePrivateSession(
  item: PrivateMoveItem,
  enabled: ReadonlySet<string>,
  unlocked: ReadonlySet<string>,
): boolean {
  if (isDirectSession(item)) return false
  if (item.isPrivate === true) return isPrivateUnlockedFor(unlocked, item.workspaceId)
  return !!item.workspaceId && enabled.has(item.workspaceId)
}

export type PrivateMoveOutcome = 'moved' | 'locked' | 'failed'

/**
 * Sends the move. A `PRIVATE_LOCKED` refusal (the server's unlock expired or was never set for
 * this connection) is reported as 'locked' without a toast, so the caller can ask for the PIN.
 */
export async function runPrivateMove(
  item: PrivateMoveItem,
  api: Pick<typeof window.electronAPI, 'sessionCommand'> & Partial<Pick<typeof window.electronAPI, 'sessionCommandPrivateMode'>>,
  notify: Pick<typeof toast, 'success' | 'error'> = toast,
  privacyMode?: PrivateMode,
  attachment?: string,
): Promise<PrivateMoveOutcome> {
  if (isDirectSession(item)) return 'failed'
  const next = item.isPrivate !== true
  try {
    const command = { type: 'setPrivate' as const, isPrivate: next, ...(next && privacyMode ? { privacyMode } : {}) }
    if (next && (privacyMode || attachment)) {
      if (!attachment || !api.sessionCommandPrivateMode) throw new Error('Privacy attachment unavailable')
      await api.sessionCommandPrivateMode(attachment, item.id, command)
    } else await api.sessionCommand(item.id, command)
    notify.success(i18n.t(next ? 'private.move.toPrivate' : 'private.move.outOfPrivate'))
    return 'moved'
  } catch (error) {
    if (isPrivateLockedError(error)) return 'locked'
    notify.error(i18n.t(next ? 'private.move.failedTo' : 'private.move.failedOut'), {
      description: next && (privacyMode || attachment) ? i18n.t('settings.privacy.transitionFailedDescription') : error instanceof Error ? error.message : String(error),
    })
    return 'failed'
  }
}

/** "Move to Private" / "Move out of Private" for a session's menu. */
export function usePrivateSessionMove(item: PrivateMoveItem) {
  const enabled = useAtomValue(privateEnabledWorkspacesAtom)
  const store = useStore()
  const policy = useAtomValue(privacyPolicySnapshotAtom)
  const unlocked = useAtomValue(privateUnlockedWorkspacesAtom)
  const setUnlocked = useSetAtom(privateUnlockedWorkspacesAtom)
  const setPinPrompt = useSetAtom(privatePinPromptAtom)
  const isPrivate = item.isPrivate === true
  const canMove = canMovePrivateSession(item, enabled, unlocked)
  const { id, workspaceId } = item

  const move = useCallback(async (mode?: PrivateMode, expectedAttachment?: string, expectedManaged?: boolean, expectedDefault?: PrivateMode): Promise<void> => {
    if (isDirectSession(item) || isDirectSession(store.get(sessionMetaMapAtom).get(id))) return
    const currentPolicy = store.get(privacyPolicySnapshotAtom)
    const managed = !isPrivate && (expectedManaged ?? (!!mode || !!(currentPolicy && currentPolicy.workspaceId === workspaceId && currentPolicy.policy.admissionAvailable)))
    let selectedDefault = expectedDefault
    let witness = expectedAttachment
    if (!isPrivate) {
      const refuse = () => toast.error(i18n.t('private.move.failedTo'), { description: i18n.t('settings.privacy.transitionFailedDescription') })
      const transport = await window.electronAPI.getTransportConnectionState().catch(() => null)
      const attached = nativeSetupAttachment(workspaceId, transport)
      if (!attached || (witness && witness !== attached)) { refuse(); return }
      witness = attached
      if (!managed && !expectedAttachment && (!currentPolicy || currentPolicy.workspaceId !== workspaceId || currentPolicy.attachment !== witness || !mayUseLegacyPrivateFallback(currentPolicy.policy))) { refuse(); return }
      if (managed && !expectedAttachment && (!currentPolicy || currentPolicy.workspaceId !== workspaceId || currentPolicy.attachment !== witness || !mayChoosePrivateMode(currentPolicy.policy, mode ?? currentPolicy.policy.defaultPrivateMode))) { refuse(); return }
      const fresh = parsePrivacyPolicy(await window.electronAPI.getWorkspacePrivacyPolicy(witness, workspaceId!).catch(() => undefined))
      const after = await window.electronAPI.getTransportConnectionState().catch(() => null)
      const snapshot = store.get(privacyPolicySnapshotAtom)
      const selected = mode ?? fresh?.defaultPrivateMode
      if (!mode && !expectedAttachment && currentPolicy && currentPolicy.workspaceId === workspaceId && currentPolicy.attachment === witness && currentPolicy.policy.defaultPrivateMode !== selected) { refuse(); return }
      if (!mode && !defaultPreferenceStillValid(fresh, selectedDefault)) { refuse(); return }
      if (!mode) selectedDefault = selected
      if (!fresh || !selected || nativeSetupAttachment(workspaceId, after) !== witness) { refuse(); return }
      if (managed) {
        if (!mayChoosePrivateMode(fresh, selected) || (snapshot && !modeChoiceStillValid(snapshot, workspaceId, selected, witness))) { refuse(); return }
      } else if (!mayUseLegacyPrivateFallback(fresh)) { refuse(); return }
    }
    const outcome = await runPrivateMove({ id, workspaceId, isPrivate }, window.electronAPI, toast, mode, witness)
    if (outcome !== 'locked' || !workspaceId) return
    // The server has Private locked for this connection: lock it here too and ask for the PIN,
    // then try the move again
    setUnlocked(prev => withoutWorkspaces(prev, [workspaceId]))
    setPinPrompt({ workspaceId, onUnlocked: retryPrivateMove(move, mode, witness, managed, selectedDefault) })
  }, [id, workspaceId, isPrivate, item, store, setUnlocked, setPinPrompt])

  return { canMove, isPrivate, move, modesAvailable: !!(!isPrivate && policy && policy.workspaceId === workspaceId && policy.policy.admissionAvailable), strictAvailable: !!(policy && policy.workspaceId === workspaceId && policy.policy.strictAvailable) }
}
