import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { createStore, Provider, useAtomValue } from 'jotai'
import type { Session } from '../../../../shared/types'
import { privateUnlockedWorkspacesAtom } from '../../../atoms/private-sessions'
import {
  extractSessionMeta, reconnectGenerationAtom, sessionAtomFamily, sessionMetaMapAtom,
  setSessionMetaAtom, windowWorkspaceIdAtom,
} from '../../../atoms/sessions'
import { useChatTranscript } from '../../useChatTranscript'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
const store = createStore()
const pending: { id: string; resolve: (session: Session | null) => void; reject: (error: Error) => void }[] = []
Object.assign(window, { electronAPI: {
  getSessionMessages: (id: string) => new Promise<Session | null>((resolve, reject) => pending.push({ id, resolve, reject })),
} })

function Chat({ id }: { id: string }) {
  const session = useAtomValue(sessionAtomFamily(id))
  const sessionMeta = useAtomValue(sessionMetaMapAtom).get(id)
  const activeWorkspaceId = useAtomValue(windowWorkspaceIdAtom)
  const unlocked = useAtomValue(privateUnlockedWorkspacesAtom)
  const { messageLoadState, handleRetryMessagesLoad } = useChatTranscript({ sessionId: id, session, sessionMeta, activeWorkspaceId })
  return <>
    <div id="transcript">{sessionMeta?.isPrivate && !unlocked.has(sessionMeta.workspaceId) ? 'Locked' : session?.messages.map(message => message.content).join(' ')}</div>
    <div id="error">{messageLoadState.error}</div>
    {messageLoadState.error && <button onClick={handleRetryMessagesLoad}>Retry</button>}
  </>
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const text = (id: string) => document.getElementById(id)?.textContent
const show = (id: string) => act(async () => { root.render(<Provider store={store}><Chat id={id}/></Provider>) })
const workspace = 'workspace-1'
const makeSession = (id: string, content?: string): Session => ({
  id, workspaceId: workspace, workspaceName: 'Workspace', isProcessing: false, lastMessageAt: 1,
  messageCount: 1, messages: content ? [{ id: 'message', role: 'user', content, timestamp: 1 }] : [],
})
const publish = (session: Session) => act(async () => {
  store.set(sessionAtomFamily(session.id), session)
  store.set(setSessionMetaAtom, session.id, extractSessionMeta(session))
})
function request(id: string) {
  const call = pending.shift()
  check(call?.id === id, `Expected request for ${id}, received ${call?.id}`)
  return call
}

try {
  store.set(windowWorkspaceIdAtom, workspace)
  await show('restored')
  const beforeMetadata = request('restored')
  await publish(makeSession('restored'))
  await act(async () => { beforeMetadata.resolve(makeSession('restored', 'stale first reply')) })
  check(!text('error') && !text('transcript'), 'Stale ownerless reply surfaced as an error or transcript')
  await act(async () => { request('restored').resolve(makeSession('restored', 'restored history')) })
  check(text('transcript') === 'restored history', 'Metadata arrival did not load the restored transcript')

  await show('late-metadata')
  await act(async () => { request('late-metadata').resolve(null) })
  check(text('error') === 'Session messages are not available', 'Missing transcript did not surface an error')
  await publish(makeSession('late-metadata'))
  await act(async () => { request('late-metadata').resolve(makeSession('late-metadata', 'late history')) })
  check(text('transcript') === 'late history' && !text('error'), 'Metadata after the failed request did not recover')

  await show('already-loaded')
  await act(async () => { request('already-loaded').resolve(makeSession('already-loaded', 'early history')) })
  await act(async () => { store.set(setSessionMetaAtom, 'already-loaded', extractSessionMeta(makeSession('already-loaded'))) })
  check(!pending.length && text('transcript') === 'early history', 'Late metadata refetched a successful transcript')

  await publish(makeSession('ordinary'))
  await show('ordinary')
  await act(async () => { request('ordinary').reject(new Error('request failed')) })
  check(text('error') === 'request failed', 'A genuine error was hidden')
  await publish({ ...makeSession('ordinary'), name: 'Renamed' })
  check(!pending.length && text('error') === 'request failed', 'An ordinary metadata edit retried the request')
  await act(async () => { document.querySelector('button')?.click() })
  await act(async () => { request('ordinary').resolve(makeSession('ordinary', 'retried history')) })
  check(text('transcript') === 'retried history' && !text('error'), 'Manual Retry failed')

  await publish(makeSession('reconnected'))
  await show('reconnected')
  const beforeReconnect = request('reconnected')
  await act(async () => { store.set(reconnectGenerationAtom, generation => generation + 1) })
  await act(async () => { beforeReconnect.resolve(makeSession('reconnected', 'stale transport reply')) })
  check(!text('error') && !text('transcript'), 'Stale reconnect reply surfaced as an error or transcript')
  await act(async () => { request('reconnected').resolve(makeSession('reconnected', 'reconnected history')) })
  check(text('transcript') === 'reconnected history', 'Reconnect did not load the visible transcript')

  await publish(makeSession('removed'))
  await show('removed')
  const beforeRemoval = request('removed')
  await act(async () => { store.set(setSessionMetaAtom, 'removed', undefined) })
  await act(async () => { beforeRemoval.resolve(makeSession('removed', 'removed history')) })
  check(!pending.length && !text('transcript'), 'Metadata removal refetched or displayed the old transcript')

  await show('previous-panel')
  const previousPanel = request('previous-panel')
  await show('next-panel')
  await act(async () => { previousPanel.reject(new Error('Previous panel failed')) })
  check(!text('error'), 'A late failure leaked into the new destination')
  await act(async () => { request('next-panel').resolve(makeSession('next-panel', 'selected history')) })
  check(text('transcript') === 'selected history', 'Changing destinations did not load the new transcript')

  await show('old-workspace')
  const beforeSwitch = request('old-workspace')
  await act(async () => { store.set(windowWorkspaceIdAtom, 'workspace-2') })
  await publish(makeSession('old-workspace'))
  await act(async () => { beforeSwitch.resolve(makeSession('old-workspace', 'old workspace history')) })
  check(!pending.length && !text('transcript'), 'A lingering panel refetched or displayed the old workspace transcript')
  await act(async () => { store.set(windowWorkspaceIdAtom, workspace) })

  await act(async () => { store.set(privateUnlockedWorkspacesAtom, new Set([workspace])) })
  await show('private')
  const ownerlessPrivate = request('private')
  await publish({ ...makeSession('private'), isPrivate: true })
  await act(async () => { ownerlessPrivate.resolve({ ...makeSession('private', 'private history'), isPrivate: true }) })
  check(!text('transcript'), 'Ownerless request populated a Private transcript')
  await act(async () => { request('private').reject(new Error('PRIVATE_LOCKED')) })
  check(text('transcript') === 'Locked', 'Private refusal did not retain the locked state')
  check(!pending.length, 'Unexpected additional transcript requests')

  result.textContent = 'CHAT_TRANSCRIPT_BROWSER_PASSED'
} catch (error) {
  result.textContent = String(error)
} finally {
  await act(async () => { root.unmount() })
}
