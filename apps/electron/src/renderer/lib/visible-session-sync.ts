import type { getDefaultStore } from 'jotai'
import type { Session } from '../../shared/types'
import { captureSessionRequest, isSessionMessagesLoading, loadedSessionsAtom, markSessionPrivateLockedAtom, sessionAtomFamily } from '../atoms/sessions'
import { isRedactedPrivateSession, privateUnlockedWorkspacesAtom } from '../atoms/private-sessions'
import { visibleSessionIdsAtom } from '../atoms/panel-stack'

type Store = ReturnType<typeof getDefaultStore>

// Backgrounded mobile tabs can miss events even if the socket looks connected.
// Check the lightweight header first. Never fetch history for an unopened chat.
export function createVisibleSessionSync(store: Store, deps: {
  metadata: (id: string) => Promise<Session | null>
  refresh: (id: string, current: () => boolean) => Promise<unknown>
  visible: () => boolean
}) {
  const checking = new Set<string>()
  async function check(id: string, resume: boolean) {
    const session = store.get(sessionAtomFamily(id))
    if (!session || (!resume && !session.isProcessing) || checking.has(id) ||
      !store.get(loadedSessionsAtom).has(id) || isSessionMessagesLoading(id) ||
      (session.isPrivate && !store.get(privateUnlockedWorkspacesAtom).has(session.workspaceId))) return
    const valid = captureSessionRequest(store.get, id)
    const current = () => valid() && deps.visible() && store.get(visibleSessionIdsAtom).has(id) &&
      store.get(loadedSessionsAtom).has(id) && !isSessionMessagesLoading(id) &&
      store.get(sessionAtomFamily(id))?.messages === session.messages &&
      store.get(sessionAtomFamily(id))?.isProcessing === session.isProcessing
    checking.add(id)
    try {
      const meta = await deps.metadata(id)
      if (!meta || meta.id !== id || meta.workspaceId !== session.workspaceId || !current()) return
      if (isRedactedPrivateSession(meta)) {
        store.set(markSessionPrivateLockedAtom, id)
        return
      }
      if (!!meta.isPrivate !== !!session.isPrivate) return
      const missing = (meta.messageCount ?? 0) > session.messages.length
      const changed = (meta.lastMessageAt ?? 0) > (session.lastMessageAt ?? 0)
      if (!!meta.isProcessing === !!session.isProcessing && !missing && !(resume && changed)) return
      // Never roll back a send that has yet to reach the server, or lose unpersisted text.
      if (session.messages.some(m => m.role === 'user' && m.isPending) && !meta.isProcessing && !changed && !missing) return
      if (meta.isProcessing && session.messages.some(m => m.isStreaming)) return
      await deps.refresh(id, current)
    } catch {
      // Transport reconnect and the next visible check can retry.
    } finally {
      checking.delete(id)
    }
  }
  return async (resume: boolean) => {
    if (deps.visible()) await Promise.all([...store.get(visibleSessionIdsAtom)].map(id => check(id, resume)))
  }
}
