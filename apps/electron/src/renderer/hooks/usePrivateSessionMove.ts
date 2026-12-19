import { useCallback } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import i18n from 'i18next'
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
  api: Pick<typeof window.electronAPI, 'sessionCommand'>,
  notify: Pick<typeof toast, 'success' | 'error'> = toast,
): Promise<PrivateMoveOutcome> {
  const next = item.isPrivate !== true
  try {
    await api.sessionCommand(item.id, { type: 'setPrivate', isPrivate: next })
    notify.success(i18n.t(next ? 'private.move.toPrivate' : 'private.move.outOfPrivate'))
    return 'moved'
  } catch (error) {
    if (!next && isPrivateLockedError(error)) return 'locked'
    notify.error(i18n.t(next ? 'private.move.failedTo' : 'private.move.failedOut'), {
      description: error instanceof Error ? error.message : String(error),
    })
    return 'failed'
  }
}

/** "Move to Private" / "Move out of Private" for a session's menu. */
export function usePrivateSessionMove(item: PrivateMoveItem) {
  const enabled = useAtomValue(privateEnabledWorkspacesAtom)
  const unlocked = useAtomValue(privateUnlockedWorkspacesAtom)
  const setUnlocked = useSetAtom(privateUnlockedWorkspacesAtom)
  const setPinPrompt = useSetAtom(privatePinPromptAtom)
  const isPrivate = item.isPrivate === true
  const canMove = canMovePrivateSession(item, enabled, unlocked)
  const { id, workspaceId } = item

  const move = useCallback(async (): Promise<void> => {
    const outcome = await runPrivateMove({ id, workspaceId, isPrivate }, window.electronAPI)
    if (outcome !== 'locked' || !workspaceId) return
    // The server has Private locked for this connection: lock it here too and ask for the PIN,
    // then try the move again
    setUnlocked(prev => withoutWorkspaces(prev, [workspaceId]))
    setPinPrompt({ workspaceId, onUnlocked: () => void move() })
  }, [id, workspaceId, isPrivate, setUnlocked, setPinPrompt])

  return { canMove, isPrivate, move }
}
