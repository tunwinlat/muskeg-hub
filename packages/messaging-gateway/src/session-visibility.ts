import type { ISessionManager } from '@craft-agent/server-core/handlers'
import { isPrivateSession } from '@craft-agent/shared/protocol'

/** Chat adapters do not have a Private unlock. Read metadata without loading the transcript. */
export function getMessagingSession(
  manager: ISessionManager,
  workspaceId: string,
  sessionId: string,
) {
  const session = manager.getSessionSnapshot(sessionId)
  return session && session.workspaceId === workspaceId && !isPrivateSession(session) && !session.isArchived ? session : null
}

/** Check the current binding as well as session visibility before delivering. */
export function isCurrentMessagingBinding(manager: ISessionManager, store: import("./binding-store").BindingStore, binding: import("./types").ChannelBinding): boolean {
  const current = store.findByChannel(binding.platform, binding.channelId, binding.threadId)
  return current?.id === binding.id && current.sessionId === binding.sessionId
    && !!getMessagingSession(manager, binding.workspaceId, binding.sessionId)
}
