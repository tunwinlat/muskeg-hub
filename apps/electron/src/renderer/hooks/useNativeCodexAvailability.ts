import { useEffect, useState } from 'react'
import type { TransportConnectionState } from '../../shared/types'

export type NativeCodexAvailability = 'pending' | 'available' | 'unavailable-windows'

type Versions = { nativeCodexExecution?: 'unavailable-windows' }
type Api = Pick<typeof window.electronAPI, 'getTransportConnectionState' | 'onTransportConnectionStateChanged' | 'getWorkspaceHostVersions' | 'getInitialHostVersions'>

/** Tracks the physical attachment, including same-URL reconnects, and discards retired replies. */
export function watchNativeCodexAvailability(api: Api, workspaceId: string | null | undefined, allowInitialHost: boolean, publish: (state: NativeCodexAvailability) => void): () => void {
  let generation = 0
  let stopped = false
  let sawEvent = false
  let lastKey: string | undefined
  const update = (state: TransportConnectionState | null) => {
    const attachment = workspaceId && state?.nativeSetupWorkspaceId === workspaceId ? state.nativeSetupAttachment : undefined
    // The attachment rotates on every handshake and workspace switch. Ignore unrelated
    // state notifications so a transient retry cannot erase a confirmed refusal.
    const key = state?.status === 'connected'
      ? attachment ? `attached:${attachment}` : !workspaceId && allowInitialHost && !state.nativeSetupWorkspaceId ? `initial:${state.url}` : 'unattached'
      : 'disconnected'
    if (key === lastKey) return
    lastKey = key
    const current = ++generation
    publish('pending')
    if (!state || state.status !== 'connected') return
    const query = attachment
      ? () => api.getWorkspaceHostVersions(attachment)
      : !workspaceId && allowInitialHost && !state.nativeSetupWorkspaceId
        ? () => api.getInitialHostVersions()
        : undefined
    if (!query) return
    Promise.resolve().then(query).then((versions: Versions) => {
      if (!stopped && current === generation) publish(versions.nativeCodexExecution === 'unavailable-windows' ? 'unavailable-windows' : 'available')
    }, () => {
      // Old hosts and unsupported/failed queries retain the historical behavior.
      if (!stopped && current === generation) publish('available')
    })
  }
  const unsubscribe = api.onTransportConnectionStateChanged?.(state => { sawEvent = true; update(state) })
  void api.getTransportConnectionState?.().then(state => { if (!stopped && !sawEvent) update(state) }, () => {
    if (!stopped && !sawEvent) update(null)
  })
  return () => { stopped = true; generation++; unsubscribe?.() }
}

export function useNativeCodexAvailability(workspaceId: string | null | undefined, allowInitialHost = false): NativeCodexAvailability {
  const key = `${workspaceId ?? ''}:${allowInitialHost}`
  const [result, setResult] = useState<{ key: string; value: NativeCodexAvailability }>({ key, value: 'pending' })
  useEffect(() => {
    const api = window.electronAPI
    if (!api?.getTransportConnectionState || !api?.getWorkspaceHostVersions) return
    return watchNativeCodexAvailability(api, workspaceId, allowInitialHost, value => setResult({ key, value }))
  }, [key, workspaceId, allowInitialHost])
  return result.key === key ? result.value : 'pending'
}
