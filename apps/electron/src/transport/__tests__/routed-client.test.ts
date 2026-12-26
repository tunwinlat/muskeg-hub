/**
 * RoutedClient tests — channel routing, workspace switch, listener re-subscription.
 */

import { describe, it, expect, mock } from 'bun:test'
import { createStore } from 'jotai'
import { RoutedClient } from '../routed-client'
import type { WsRpcClient, TransportConnectionState } from '../client'
import {
  acceptPrivateUnlockAtom, acknowledgePrivateLockAtom, captureBrowserPanePublication,
  pendingPrivateLocksAtom, privateUnlockedWorkspacesAtom, setPrivateUnlockAttemptAtom,
} from '../../renderer/atoms/private-sessions'
import { retryPrivateLock } from '../../renderer/lib/private-lock-retry'

// ---------------------------------------------------------------------------
// Minimal WsRpcClient stub
// ---------------------------------------------------------------------------

function stubClient(overrides?: Partial<WsRpcClient>): WsRpcClient {
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const capabilities = new Map<string, (...args: any[]) => any>()

  return {
    connect: mock(() => {}),
    destroy: mock(() => {}),
    invoke: mock(async () => undefined),
    on: mock((channel: string, cb: (...args: any[]) => void) => {
      let set = listeners.get(channel)
      if (!set) { set = new Set(); listeners.set(channel, set) }
      set.add(cb)
      return () => { set!.delete(cb) }
    }),
    handleCapability: mock((channel: string, handler: (...args: any[]) => any) => {
      capabilities.set(channel, handler)
    }),
    isChannelAvailable: mock(() => true),
    getConnectionState: mock((): TransportConnectionState => ({
      mode: 'local', status: 'connected', url: 'ws://127.0.0.1:9000', attempt: 0, updatedAt: Date.now(),
    })),
    onConnectionStateChanged: mock((cb: (state: TransportConnectionState) => void) => {
      cb({ mode: 'local', status: 'connected', url: 'ws://127.0.0.1:9000', attempt: 0, updatedAt: Date.now() })
      return () => {}
    }),
    reconnectNow: mock(() => {}),
    emitReconnected: mock((isStale: boolean) => {
      const set = listeners.get('__transport:reconnected')
      if (!set) return
      for (const cb of set) {
        try { cb(isStale) } catch { /* listener errors must not break transport */ }
      }
    }),
    // expose internals for assertions
    _listeners: listeners,
    _capabilities: capabilities,
    ...overrides,
  } as any
}

// Use real channel constants — RoutedClient routes based on isLocalOnly()
import { isLocalOnly, RPC_CHANNELS } from '@craft-agent/shared/protocol'

const LOCAL_CHANNEL = RPC_CHANNELS.window.GET_WORKSPACE   // LOCAL_ONLY
const REMOTE_CHANNEL = RPC_CHANNELS.sessions.GET           // REMOTE_ELIGIBLE
const SWITCH_CHANNEL = RPC_CHANNELS.window.SWITCH_WORKSPACE

describe('RoutedClient', () => {
  describe('routing', () => {
    it('routes LOCAL_ONLY invokes to localClient', async () => {
      const local = stubClient({ invoke: mock(async () => 'local-result') })
      const workspace = stubClient()
      const routed = new RoutedClient(local, workspace)

      const result = await routed.invoke(LOCAL_CHANNEL)
      expect(result).toBe('local-result')
      expect(local.invoke).toHaveBeenCalledWith(LOCAL_CHANNEL)
      expect(workspace.invoke).not.toHaveBeenCalled()
    })

    it('routes REMOTE_ELIGIBLE invokes to workspaceClient', async () => {
      const local = stubClient()
      const workspace = stubClient({ invoke: mock(async () => 'ws-result') })
      const routed = new RoutedClient(local, workspace)

      const result = await routed.invoke(REMOTE_CHANNEL)
      expect(result).toBe('ws-result')
      expect(workspace.invoke).toHaveBeenCalledWith(REMOTE_CHANNEL)
      expect(local.invoke).not.toHaveBeenCalled()
    })

    it('sends native login to the workspace host instead of the desktop host', async () => {
      const local = stubClient()
      const workspace = stubClient({ invoke: mock(async () => ({ state: 'pending' })) })
      const routed = new RoutedClient(local, workspace)

      expect(await routed.invoke(RPC_CHANNELS.nativeAgent.SETUP, 'muse', 'login')).toEqual({ state: 'pending' })
      expect(workspace.invoke).toHaveBeenCalledWith(RPC_CHANNELS.nativeAgent.SETUP, 'muse', 'login')
      expect(local.invoke).not.toHaveBeenCalled()
    })

    it('relocks the local workspace on the local connection after switching to a mirror', async () => {
      const local = stubClient()
      const mirror = stubClient()
      const routed = new RoutedClient(local, mirror)
      routed.setWorkspaceMapping('mirror-entry', 'local-workspace')

      await routed.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, 'local-workspace')
      expect(local.invoke).toHaveBeenCalledWith(RPC_CHANNELS.workspace.PRIVATE_LOCK, 'local-workspace')
      expect(mirror.invoke).not.toHaveBeenCalled()

      await routed.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, 'mirror-entry')
      expect(mirror.invoke).toHaveBeenCalledWith(RPC_CHANNELS.workspace.PRIVATE_LOCK, 'local-workspace')
    })

    it('acknowledges a failed mirror lock after its owning client is retired without locking the replacement', async () => {
      const local = stubClient({
        invoke: mock(async () => ({
          workspaceId: 'new-mirror',
          remoteServer: { url: 'wss://other.example.com', token: 'fixture', remoteWorkspaceId: 'new-remote' },
        })),
      })
      const original = stubClient({
        invoke: mock(async (channel: string) => {
          if (channel === RPC_CHANNELS.workspace.PRIVATE_LOCK) throw new Error('fixture disconnected')
          return { ok: true }
        }),
      })
      const replacement = stubClient({ invoke: mock(async () => ({ ok: true })) })
      const routed = new RoutedClient(local, original)
      routed.setWorkspaceMapping('old-mirror', 'old-remote')
      routed.setClientFactory(() => replacement)

      await routed.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, 'old-mirror', '123456')
      await expect(routed.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, 'old-mirror')).rejects.toThrow('fixture disconnected')
      expect(original.invoke).toHaveBeenCalledWith(RPC_CHANNELS.workspace.PRIVATE_LOCK, 'old-remote')
      await routed.invoke(SWITCH_CHANNEL)
      expect(original.destroy).toHaveBeenCalledTimes(1)
      await routed.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, 'new-mirror', '123456')
      await expect(routed.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, 'old-mirror')).resolves.toBeUndefined()
      expect(original.invoke).toHaveBeenCalledTimes(2)
      expect(replacement.invoke).toHaveBeenCalledTimes(1)
      expect(replacement.invoke).toHaveBeenCalledWith(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, 'new-remote', '123456')
    })

    it('does not apply an old relock to a fresh PIN grant when revisiting the same mirror before the UI receives success', async () => {
      const workspace = 'mirror-entry'
      const config = { url: 'wss://example.com', token: 'fixture', remoteWorkspaceId: 'remote-workspace' }
      const local = stubClient({
        invoke: mock(async (_channel: string, id: string) => ({ workspaceId: id, remoteServer: id === workspace ? config : null })),
      })
      const original = stubClient({
        invoke: mock(async (channel: string) => {
          if (channel === RPC_CHANNELS.workspace.PRIVATE_LOCK) throw new Error('fixture disconnected')
          return { ok: true }
        }),
      })
      const replacement = stubClient({ invoke: mock(async () => ({ ok: true })) })
      const routed = new RoutedClient(local, original)
      routed.setWorkspaceMapping(workspace, config.remoteWorkspaceId)
      routed.setClientFactory(() => replacement)

      const store = createStore()
      const first = await routed.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace, '123456')
      store.set(acceptPrivateUnlockAtom, workspace, first.lockGrantId)
      store.set(privateUnlockedWorkspacesAtom, new Set())
      const request = store.get(pendingPrivateLocksAtom).get(workspace)!
      const rejected = Promise.withResolvers<unknown>()
      const allowRetry = Promise.withResolvers<void>()
      const settled = Promise.withResolvers<void>()
      const lock = mock(async () => {
        await allowRetry.promise
        await routed.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, workspace, request.lockGrantId)
      }).mockImplementationOnce(() => routed.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, workspace, request.lockGrantId))
      const stop = retryPrivateLock({
        lock,
        isPending: () => store.get(pendingPrivateLocksAtom).get(workspace) === request,
        onAcknowledged: () => {
          store.set(acknowledgePrivateLockAtom, request)
          settled.resolve()
        },
        onFailure: rejected.resolve,
        delayMs: 0,
      })

      await rejected.promise
      await routed.invoke(SWITCH_CHANNEL, 'local-workspace')
      await routed.invoke(SWITCH_CHANNEL, workspace)
      const pinAttempt = {}
      store.set(setPrivateUnlockAttemptAtom, pinAttempt, true)
      const fresh = await routed.invoke(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, workspace, '123456')
      expect(fresh.lockGrantId).not.toBe(first.lockGrantId)

      allowRetry.resolve()
      await settled.promise
      expect(original.destroy).toHaveBeenCalledTimes(1)
      expect(store.get(pendingPrivateLocksAtom).size).toBe(0)
      expect(replacement.invoke).toHaveBeenCalledTimes(1)
      expect(replacement.invoke).toHaveBeenCalledWith(RPC_CHANNELS.workspace.PRIVATE_UNLOCK, config.remoteWorkspaceId, '123456')
      expect(captureBrowserPanePublication(store.get)()).toBe(false)

      store.set(acceptPrivateUnlockAtom, workspace, fresh.lockGrantId)
      store.set(setPrivateUnlockAttemptAtom, pinAttempt, false)
      expect(captureBrowserPanePublication(store.get)()).toBe(true)
      stop()
    })

    it('routes LOCAL_ONLY listeners to localClient', () => {
      const local = stubClient()
      const workspace = stubClient()
      const routed = new RoutedClient(local, workspace)

      const cb = mock(() => {})
      routed.on(LOCAL_CHANNEL, cb)

      expect(local.on).toHaveBeenCalledWith(LOCAL_CHANNEL, cb)
      expect(workspace.on).not.toHaveBeenCalledWith(LOCAL_CHANNEL, expect.any(Function))
    })

    it('routes REMOTE_ELIGIBLE listeners to workspaceClient', () => {
      const local = stubClient()
      const workspace = stubClient()
      const routed = new RoutedClient(local, workspace)

      const cb = mock(() => {})
      routed.on(REMOTE_CHANNEL, cb)

      expect(workspace.on).toHaveBeenCalledWith(REMOTE_CHANNEL, cb)
    })
  })

  describe('workspace switch', () => {
    // SWITCH_WORKSPACE is LOCAL_ONLY — the switch result mock goes on localClient
    it('swaps workspaceClient when SWITCH_WORKSPACE returns remoteServer', async () => {
      const local = stubClient({
        invoke: mock(async () => ({
          workspaceId: 'ws-2',
          remoteServer: { url: 'wss://remote:9001', token: 'tok', remoteWorkspaceId: 'rw-1' },
        })),
      })
      const workspace = stubClient()

      const newRemote = stubClient()
      const routed = new RoutedClient(local, workspace)
      routed.setClientFactory(() => newRemote)

      await routed.invoke(SWITCH_CHANNEL)

      // New client should have been connected
      expect(newRemote.connect).toHaveBeenCalled()
      // Old workspace client should have been destroyed (it's not the local client)
      expect(workspace.destroy).toHaveBeenCalled()
    })

    it('reverts to localClient when switching to local workspace', async () => {
      const local = stubClient({
        invoke: mock(async () => ({
          workspaceId: 'ws-local',
          remoteServer: null,
        })),
      })
      const remoteWs = stubClient()

      const routed = new RoutedClient(local, remoteWs)
      await routed.invoke(SWITCH_CHANNEL)

      // Remote client should be destroyed
      expect(remoteWs.destroy).toHaveBeenCalled()
      // Subsequent REMOTE_ELIGIBLE calls should go to localClient
      await routed.invoke(REMOTE_CHANNEL)
      expect(local.invoke).toHaveBeenCalledWith(REMOTE_CHANNEL)
    })

    it('re-subscribes REMOTE_ELIGIBLE listeners on swap (make-before-break)', async () => {
      const local = stubClient({
        invoke: mock(async () => ({
          workspaceId: 'ws-2',
          remoteServer: { url: 'wss://remote:9001', token: 'tok', remoteWorkspaceId: 'rw-1' },
        })),
      })
      const workspace = stubClient()

      const newRemote = stubClient()
      const routed = new RoutedClient(local, workspace)
      routed.setClientFactory(() => newRemote)

      // Subscribe a listener before switch
      const cb = mock(() => {})
      routed.on(REMOTE_CHANNEL, cb)
      expect(workspace.on).toHaveBeenCalledWith(REMOTE_CHANNEL, cb)

      // Trigger switch
      await routed.invoke(SWITCH_CHANNEL)

      // Listener should be re-subscribed on the new client
      expect(newRemote.on).toHaveBeenCalledWith(REMOTE_CHANNEL, cb)
    })

    it('re-registers capabilities on swap', async () => {
      const local = stubClient({
        invoke: mock(async () => ({
          workspaceId: 'ws-2',
          remoteServer: { url: 'wss://remote:9001', token: 'tok', remoteWorkspaceId: 'rw-1' },
        })),
      })
      const workspace = stubClient()

      const newRemote = stubClient()
      const routed = new RoutedClient(local, workspace)
      routed.setClientFactory(() => newRemote)

      const handler = mock(async () => 'capability-result')
      routed.handleCapability('test:capability', handler)

      await routed.invoke(SWITCH_CHANNEL)

      expect(newRemote.handleCapability).toHaveBeenCalledWith('test:capability', handler)
    })
  })

  describe('handleCapabilityFrom', () => {
    it('hands the handler the client the request came in on, on both clients and after a swap', async () => {
      const local = stubClient({
        invoke: mock(async () => ({
          workspaceId: 'ws-2',
          remoteServer: { url: 'wss://remote:9001', token: 'tok', remoteWorkspaceId: 'rw-1' },
        })),
      })
      const workspace = stubClient()
      const newRemote = stubClient()
      const routed = new RoutedClient(local, workspace)
      routed.setClientFactory(() => newRemote)

      const seen: unknown[] = []
      routed.handleCapabilityFrom('test:from', (source, arg: string) => { seen.push(source); return arg })
      await routed.invoke(SWITCH_CHANNEL)

      const call = (client: WsRpcClient) => (client as any)._capabilities.get('test:from')('x')
      expect(await call(local)).toBe('x')
      expect(await call(workspace)).toBe('x')
      expect(await call(newRemote)).toBe('x')
      expect(seen).toEqual([local, workspace, newRemote])
    })
  })

  describe('connection state', () => {
    it('delegates getConnectionState to workspaceClient', () => {
      const expectedState: TransportConnectionState = {
        mode: 'remote', status: 'reconnecting', url: 'wss://remote:9001',
        attempt: 2, updatedAt: Date.now(),
      }
      const local = stubClient()
      const workspace = stubClient({ getConnectionState: mock(() => expectedState) })
      const routed = new RoutedClient(local, workspace)

      expect(routed.getConnectionState()).toEqual(expectedState)
    })

    it('notifies connection state listeners on change', () => {
      let capturedCb: ((state: TransportConnectionState) => void) | null = null
      const workspace = stubClient({
        onConnectionStateChanged: mock((cb: (state: TransportConnectionState) => void) => {
          capturedCb = cb
          // Initial callback
          cb({ mode: 'remote', status: 'connected', url: 'wss://remote', attempt: 0, updatedAt: Date.now() })
          return () => {}
        }),
      })
      const local = stubClient()
      const routed = new RoutedClient(local, workspace)

      const listener = mock(() => {})
      routed.onConnectionStateChanged(listener)

      // Should have received initial state
      expect(listener).toHaveBeenCalled()

      // Simulate a state change via the captured workspace client callback
      capturedCb!({ mode: 'remote', status: 'reconnecting', url: 'wss://remote', attempt: 1, updatedAt: Date.now() })

      // 1: initial from onConnectionStateChanged → callback(getConnectionState())
      // 2: the simulated change forwarded through connectionStateListeners
      expect(listener).toHaveBeenCalledTimes(2)
    })

    it('delegates reconnectNow to workspaceClient', () => {
      const local = stubClient()
      const workspace = stubClient()
      const routed = new RoutedClient(local, workspace)

      routed.reconnectNow()
      expect(workspace.reconnectNow).toHaveBeenCalled()
    })
  })

  describe('cleanup', () => {
    it('unsubscribes listeners when cleanup function is called', () => {
      const local = stubClient()
      const workspace = stubClient()
      const routed = new RoutedClient(local, workspace)

      const cb = mock(() => {})
      const unsub = routed.on(REMOTE_CHANNEL, cb)

      // Should be tracked
      unsub()

      // After cleanup, switching workspace should not attempt to re-subscribe this listener
      // (no error thrown = success)
    })
  })
})

describe('RoutedClient.destroy', () => {
  it('destroys both sockets and drops every listener and capability', () => {
    const local = stubClient()
    const remote = stubClient()
    const routed = new RoutedClient(local, remote)

    const unsubRemote = mock(() => {})
    ;(remote.on as any) = mock(() => unsubRemote)
    routed.on(REMOTE_CHANNEL, () => {})
    routed.onConnectionStateChanged(() => {})
    routed.handleCapability('client:test', () => {})

    routed.destroy()

    expect(remote.destroy).toHaveBeenCalledTimes(1)
    expect(local.destroy).toHaveBeenCalledTimes(1)
    expect(unsubRemote).toHaveBeenCalledTimes(1)
  })

  it('destroys the local client once when the workspace client is the local client', () => {
    const local = stubClient()
    const routed = new RoutedClient(local, local)
    routed.destroy()
    expect(local.destroy).toHaveBeenCalledTimes(1)
  })
})

describe('isLocalOnly consistency', () => {
  it('correctly classifies window channels as LOCAL_ONLY', () => {
    expect(isLocalOnly(LOCAL_CHANNEL)).toBe(true)
  })

  it('correctly classifies session channels as REMOTE_ELIGIBLE', () => {
    expect(isLocalOnly(REMOTE_CHANNEL)).toBe(false)
  })
})
