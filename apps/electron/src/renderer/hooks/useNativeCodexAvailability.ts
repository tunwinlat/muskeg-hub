import { useEffect, useState } from 'react'
import type { TransportConnectionState } from '../../shared/types'

export type NativeCodexAvailability = 'pending' | 'available' | 'legacy' | 'unavailable-windows' | 'unavailable-macos' | 'unknown'

export function canSelectNativeCodex(state: NativeCodexAvailability): boolean {
  return state === 'available' || state === 'legacy'
}

export function nativeCodexAvailabilityMessage(state: NativeCodexAvailability): string {
  if (state === 'unavailable-windows') return 'onboarding.providerSelect.codexUnavailableWindows'
  if (state === 'unavailable-macos') return 'onboarding.providerSelect.codexUnavailableMacos'
  if (state === 'pending') return 'common.checking'
  if (state === 'legacy') return 'onboarding.providerSelect.codexCapabilityLegacy'
  return 'onboarding.providerSelect.codexCapabilityUnknown'
}

type Versions = { node: string; nativeCodexExecution?: 'available' | 'unavailable-windows' | 'unavailable-macos' | 'unknown' }
type Api = Pick<typeof window.electronAPI, 'getTransportConnectionState' | 'onTransportConnectionStateChanged' | 'getWorkspaceHostVersions' | 'getInitialHostVersions'>

// Attachment tokens rotate at each handshake. Retain platform refusals across component remounts,
// bounded so retired sockets cannot accumulate indefinitely in a long-running renderer.
const refusals = new Map<string, 'unavailable-windows' | 'unavailable-macos'>()
const MAX_REFUSALS = 32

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
      ? attachment ? `attached:${workspaceId}:${attachment}` : !workspaceId && allowInitialHost && !state.nativeSetupWorkspaceId ? `initial:${state.url}` : 'unattached'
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
      if (!stopped && current === generation) {
        if (!versions || typeof versions !== 'object' || Array.isArray(versions) || typeof versions.node !== 'string' || !versions.node.trim()) {
          lastKey = undefined
          publish(refusals.get(key) ?? 'unknown')
          return
        }
        const advertised = versions.nativeCodexExecution
        if ((advertised === 'unavailable-windows' || advertised === 'unavailable-macos') && attachment) {
          refusals.set(key, advertised)
          if (refusals.size > MAX_REFUSALS) refusals.delete(refusals.keys().next().value!)
        }
        const value = refusals.get(key) ?? (advertised === 'available' || advertised === 'unavailable-windows' || advertised === 'unavailable-macos' ? advertised : attachment && !Object.hasOwn(versions, 'nativeCodexExecution') ? 'legacy' : 'unknown')
        if (value === 'unknown') lastKey = undefined
        publish(value)
      }
    }, () => {
      if (!stopped && current === generation) {
        // A later route notification may retry this attachment, including first-run.
        lastKey = undefined
        publish(refusals.get(key) ?? 'unknown')
      }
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
