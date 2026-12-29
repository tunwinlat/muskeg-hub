import * as React from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import type { Session } from '../../shared/types'
import {
  ensureSessionMessagesLoadedAtom,
  forceSessionMessagesReloadAtom,
  loadedSessionsAtom,
  reconnectGenerationAtom,
  sessionMetaMapAtom,
  windowWorkspaceGenerationAtom,
  type SessionMeta,
} from '../atoms/sessions'
import { deriveSessionMessagesLoadState, formatSessionLoadFailure } from '../lib/session-load'

export function useChatTranscript({ sessionId, session, sessionMeta, activeWorkspaceId, remoteWorkspaceId }: {
  sessionId: string
  session: Session | null | undefined
  sessionMeta?: SessionMeta
  activeWorkspaceId: string | null
  remoteWorkspaceId?: string
}) {
  const messagesLoaded = useAtomValue(loadedSessionsAtom).has(sessionId)
  const owner = sessionMeta?.workspaceId
  const workspaceGeneration = useAtomValue(windowWorkspaceGenerationAtom)
  const reconnectGeneration = useAtomValue(reconnectGenerationAtom)
  const store = useStore()
  const transcriptTarget = React.useRef<{ sessionId: string; workspaceGeneration: number; owner: string | undefined } | null>(null)

  // Fallback: ensure messages are loaded when session is viewed
  const ensureMessagesLoaded = useSetAtom(ensureSessionMessagesLoadedAtom)
  const forceMessagesReload = useSetAtom(forceSessionMessagesReloadAtom)
  const [messagesLoadError, setMessagesLoadError] = React.useState<string | null>(null)
  const [messagesRetrying, setMessagesRetrying] = React.useState(false)
  const autoForcedReloadSessionRef = React.useRef<string | null>(null)
  const shouldForceInitialMessagesReload = React.useMemo(() => {
    const expectedMessageCount = session?.messageCount ?? sessionMeta?.messageCount ?? 0
    return messagesLoaded
      && !!session
      && (session.messages?.length ?? 0) === 0
      && (expectedMessageCount > 0 || !!session.lastFinalMessageId || !!sessionMeta?.lastFinalMessageId)
  }, [messagesLoaded, session, sessionMeta])

  const isCurrentTarget = React.useCallback(() => {
    const target = transcriptTarget.current
    return target?.sessionId === sessionId && target.workspaceGeneration === workspaceGeneration
      && (target.owner === undefined || target.owner === owner)
      && (!owner || !activeWorkspaceId || owner === activeWorkspaceId || owner === remoteWorkspaceId)
      && store.get(windowWorkspaceGenerationAtom) === workspaceGeneration
      && store.get(reconnectGenerationAtom) === reconnectGeneration
      && store.get(sessionMetaMapAtom).get(sessionId)?.workspaceId === owner
  }, [sessionId, activeWorkspaceId, remoteWorkspaceId, owner, workspaceGeneration, reconnectGeneration, store])

  React.useEffect(() => {
    if (transcriptTarget.current?.sessionId !== sessionId) {
      transcriptTarget.current = { sessionId, workspaceGeneration, owner }
    }
    // A restored panel can start before its metadata arrives. Once bound, keep the
    // same owner and workspace so deletions and workspace switches don't refetch it.
    if (!isCurrentTarget()) return
    transcriptTarget.current.owner = owner

    let cancelled = false
    setMessagesLoadError(null)
    setMessagesRetrying(false)

    if (shouldForceInitialMessagesReload && autoForcedReloadSessionRef.current === sessionId) {
      setMessagesLoadError('Session messages are not available')
      return () => {
        cancelled = true
      }
    }

    const useForceReload = shouldForceInitialMessagesReload
    if (useForceReload) {
      autoForcedReloadSessionRef.current = sessionId
    }

    const loadPromise = useForceReload
      ? forceMessagesReload(sessionId)
      : ensureMessagesLoaded(sessionId)

    loadPromise
      .then((loadedSession) => {
        if (!cancelled && isCurrentTarget() && !loadedSession) {
          setMessagesLoadError('Session messages are not available')
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && isCurrentTarget()) {
          setMessagesLoadError(formatSessionLoadFailure(error))
        }
      })

    return () => {
      cancelled = true
    }
  }, [sessionId, workspaceGeneration, owner, isCurrentTarget,
    ensureMessagesLoaded, forceMessagesReload, shouldForceInitialMessagesReload, messagesLoaded])

  const handleRetryMessagesLoad = React.useCallback(async () => {
    if (!isCurrentTarget()) return
    setMessagesLoadError(null)
    setMessagesRetrying(true)

    try {
      const loadedSession = await forceMessagesReload(sessionId)
      if (isCurrentTarget() && !loadedSession) {
        setMessagesLoadError('Session messages are not available')
      }
    } catch (error) {
      if (isCurrentTarget()) setMessagesLoadError(formatSessionLoadFailure(error))
    } finally {
      if (isCurrentTarget()) setMessagesRetrying(false)
    }
  }, [forceMessagesReload, isCurrentTarget, sessionId])

  const messageLoadState = React.useMemo(() => deriveSessionMessagesLoadState({
    session,
    sessionMeta,
    messagesLoaded,
    loadError: messagesLoadError,
  }), [session, sessionMeta, messagesLoaded, messagesLoadError])

  return { messageLoadState, messagesRetrying, handleRetryMessagesLoad }
}
