/**
 * Private sessions on the push stream (#14).
 *
 * The RPC guards in `private-access.ts` cover what a connection asks for; this covers what the
 * server pushes. Session events go to every connection of the workspace, so without a filter a
 * locked connection (e.g. a web UI tab with devtools open) would read a private session's user
 * messages, streamed text, title, tool input and output whenever it runs.
 *
 * `createPrivatePushFilter` builds a `PushFilter` for the transport (`WsRpcServer`). For each
 * recipient it asks the one visibility predicate, `canSeeSession`, and:
 * - passes the event unchanged when the session isn't private or the connection has unlocked it;
 * - otherwise sends only the events in `LOCKED_SESSION_EVENTS`, rebuilt from non-content fields,
 *   and drops every other event (allowlist: an event type added later is dropped by default).
 *
 * The check doesn't slide the unlock's TTL: only RPCs a person makes do. So an unlock that expires
 * while a private session streams stops the content mid-stream.
 */

import {
  browserPaneSessionIds, isRemoteBrowserOwner, RPC_CHANNELS, type BrowserInstanceInfo, type SessionEvent,
} from '@craft-agent/shared/protocol'
import { canSeeSession, privateUnlocks, redactBrowserPaneInfo, type PrivateSessionRef, type PrivateUnlockStore } from './private-access'

/** Who the session belongs to and whether it's private; null/undefined for an unknown id. Must be an in-memory lookup. */
export type PrivateSessionLookup = (sessionId: string) => PrivateSessionRef | null | undefined

/** Same shape as the transport's `PushFilter` (kept structural so this module doesn't depend on the transport). */
export type PrivatePushFilter = (channel: string, args: any[], clientId: string) => any[] | null

type LockedEventBuilder = (event: any) => SessionEvent | null

const idOnly: LockedEventBuilder = (event) => ({ type: event.type, sessionId: event.sessionId })

/**
 * Session events a locked connection still receives for a private session, and what each carries.
 * None carries anything derived from the conversation; each matches a field `redactPrivateSession`
 * keeps (or the session's existence), so the redacted list stays correct without content:
 * - session_created / session_deleted: id only (the client fetches the redacted session / drops it)
 * - session_archived / session_unarchived: id only (`isArchived` is kept by the redaction)
 * - complete: id and `hasUnread` (ends `isProcessing`; unread is public through the unread summary)
 * - session_metadata_changed: only `changes.isPrivate`, so a session moved into Private leaves the
 *   regular lists; dropped when the change has no `isPrivate`
 */
export const LOCKED_SESSION_EVENTS: Readonly<Record<string, LockedEventBuilder>> = {
  session_created: idOnly,
  session_deleted: idOnly,
  session_archived: idOnly,
  session_unarchived: idOnly,
  complete: (event) => ({
    type: 'complete',
    sessionId: event.sessionId,
    ...(typeof event.hasUnread === 'boolean' && { hasUnread: event.hasUnread }),
  }),
  session_metadata_changed: (event) => {
    const changes = event.changes as Record<string, unknown> | undefined
    if (!changes || typeof changes.isPrivate !== 'boolean') return null
    return { type: 'session_metadata_changed', sessionId: event.sessionId, changes: { isPrivate: changes.isPrivate } }
  },
}

/** A session event as a connection that can't see the (private) session receives it; null = not sent. */
export function lockedSessionEvent(event: SessionEvent): SessionEvent | null {
  const build = LOCKED_SESSION_EVENTS[event.type]
  return build ? build(event) : null
}

/**
 * The transport push filter for Private. Channels:
 * - sessions:event → `LOCKED_SESSION_EVENTS` (everything else dropped)
 * - sessions:filesChanged, prWatch:changed, tasks:generated (keyed by the orchestrator session) → dropped
 * - browserPane:stateChanged for a pane of a private session → sent as `redactBrowserPaneInfo` builds it (keep-list, no page fields)
 * Other channels, and events about sessions that aren't private, pass unchanged.
 * An unknown session id passes: it isn't in memory, so the server holds nothing of it to leak;
 * deleted private sessions stay known through the lookup (see SessionManager.getSessionPrivacy).
 */
export function createPrivatePushFilter(
  lookup: PrivateSessionLookup,
  store: PrivateUnlockStore = privateUnlocks,
): PrivatePushFilter {
  /** True when the session is private and this client can't see it. */
  const hidden = (sessionId: unknown, clientId: string): boolean => {
    if (typeof sessionId !== 'string' || !sessionId) return false
    const ref = lookup(sessionId)
    if (!ref || ref.isPrivate !== true) return false
    return !canSeeSession({ clientId }, ref, store)
  }

  return (channel, args, clientId) => {
    switch (channel) {
      case RPC_CHANNELS.sessions.EVENT: {
        const event = args[0] as SessionEvent | undefined
        if (!event || !hidden((event as { sessionId?: unknown }).sessionId, clientId)) return args
        const locked = lockedSessionEvent(event)
        return locked ? [locked] : null
      }
      case RPC_CHANNELS.sessions.FILES_CHANGED:
      case RPC_CHANNELS.prWatch.CHANGED:
        return hidden(args[0], clientId) ? null : args
      case RPC_CHANNELS.tasks.GENERATED:
        return hidden((args[1] as { orchestratorSessionId?: unknown } | undefined)?.orchestratorSessionId, clientId) ? null : args
      case RPC_CHANNELS.browserPane.STATE_CHANGED: {
        const info = args[0] as BrowserInstanceInfo | undefined
        if (!info) return args
        // A mirror's authority lives on another connection. The synchronous
        // push is only a notification to refresh through the guarded LIST.
        const restricted = browserPaneSessionIds(info).some(id => {
          if (isRemoteBrowserOwner(id)) return true
          const ref = lookup(id)
          return !ref || !canSeeSession({ clientId }, ref, store)
        })
        return restricted ? [redactBrowserPaneInfo(info)] : args
      }
      default:
        return args
    }
  }
}
