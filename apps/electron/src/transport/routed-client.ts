/**
 * RoutedClient — client-side channel router.
 *
 * Wraps two WsRpcClient instances: localClient (always the embedded Electron
 * server) and workspaceClient (whichever server owns the active workspace).
 *
 * - LOCAL_ONLY channels always route to localClient
 * - Everything else routes to workspaceClient
 * - On workspace switch, workspaceClient is swapped and REMOTE_ELIGIBLE
 *   listeners are re-subscribed transparently (make-before-break)
 */

import { randomUUID } from 'node:crypto'
import { staleWorkspaceAttachment, type WsRpcClient, type TransportConnectionState } from './client'
import type { RpcClient } from '@craft-agent/server-core/transport'
import type { PublicRemoteServerConfig } from '@craft-agent/core/types'
import { isLocalOnly, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { PRIVACY_CHANNELS } from '../shared/privacy-policy'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ListenerEntry {
  callback: (...args: any[]) => void
  unsub: () => void
}

/** Returned by the enhanced SWITCH_WORKSPACE handler. */
export interface WorkspaceSwitchResult {
  workspaceId: string
  remoteServer?: PublicRemoteServerConfig | null
}

/** Factory to create a new WsRpcClient for a remote workspace. */
export type WorkspaceClientFactory = (remoteServer: PublicRemoteServerConfig, localWorkspaceId: string) => WsRpcClient

interface PrivateUnlockGrant {
  id: string
  client: WsRpcClient
  localWorkspaceId: string
  workspaceId: string
}

// ---------------------------------------------------------------------------
// RoutedClient
// ---------------------------------------------------------------------------

export class RoutedClient implements RpcClient {
  private workspaceClient: WsRpcClient

  /** REMOTE_ELIGIBLE listener registry — survives workspace switches. */
  private remoteListeners = new Map<string, Set<ListenerEntry>>()

  /**
   * Capability handlers — re-registered on workspace switch. Each entry builds the handler for
   * one underlying client, so a handler that wants to know which server called can be told.
   */
  private capabilities = new Map<string, (client: WsRpcClient) => (...args: any[]) => Promise<any> | any>()

  /** Connection state listeners (delegates to workspaceClient). */
  private connectionStateListeners = new Set<(state: TransportConnectionState) => void>()
  private connectionStateUnsub: (() => void) | null = null

  /** Factory for creating remote workspace clients on switch. */
  private clientFactory: WorkspaceClientFactory | null = null

  /**
   * Workspace ID mapping — translates local workspace IDs to remote ones.
   * When set, REMOTE_ELIGIBLE invoke() calls replace the local ID in
   * arguments with the remote ID so the server can resolve the workspace.
   */
  private workspaceSwitches = 0
  private nativeRouteKnown = true
  private nativeRouteGeneration = 0
  private workspaceIdMapping: { localId: string; remoteId: string } | null = null
  private privateUnlockConnections = new Map<string, PrivateUnlockGrant>()
  private privateUnlockGrants = new Map<string, PrivateUnlockGrant>()
  private retiredWorkspaceClients = new WeakSet<WsRpcClient>()

  constructor(
    private readonly localClient: WsRpcClient,
    initialWorkspaceClient: WsRpcClient,
  ) {
    this.workspaceClient = initialWorkspaceClient
    this.bindConnectionState()
  }

  /** Set factory for creating remote workspace clients. */
  setClientFactory(factory: WorkspaceClientFactory): void {
    this.clientFactory = factory
  }

  /**
   * Set workspace ID mapping for remote workspaces.
   * When a remote workspace is active, RPC calls pass the local workspace ID
   * as arguments, but the remote server only knows its own workspace IDs.
   * This mapping translates local → remote in invoke() arguments.
   */
  setWorkspaceMapping(localId: string, remoteId: string): void {
    this.nativeRouteGeneration++
    this.workspaceIdMapping = { localId, remoteId }
  }

  /** Clear workspace ID mapping (when switching to a local workspace). */
  clearWorkspaceMapping(): void {
    this.nativeRouteGeneration++
    this.workspaceIdMapping = null
  }

  getRemoteWorkspaceConnection(): { client: WsRpcClient; workspaceId: string } | null {
    if (!this.workspaceIdMapping || this.workspaceClient === this.localClient) return null
    return { client: this.workspaceClient, workspaceId: this.workspaceIdMapping.remoteId }
  }

  getCapabilityRouteGeneration(): number | null {
    return this.workspaceSwitches === 0 && this.nativeRouteKnown ? this.nativeRouteGeneration : null
  }

  isCapabilityRouteCurrent(client: WsRpcClient, generation: number | null): boolean {
    return generation !== null && this.getCapabilityRouteGeneration() === generation &&
      (client === this.localClient || client === this.workspaceClient) && !this.retiredWorkspaceClients.has(client)
  }

  // -------------------------------------------------------------------------
  // RpcClient interface
  // -------------------------------------------------------------------------

  async invoke(channel: string, ...args: any[]): Promise<any> {
    if (channel === RPC_CHANNELS.window.SWITCH_WORKSPACE) return this.switchWorkspace(args)
    // A workspace switch can finish before AppShell relocks the workspace it
    // just left. A remote connection that was replaced is already destroyed.
    // Keep that lock off the new remote connection and clear any local grant.
    const locksOtherWorkspace = channel === RPC_CHANNELS.workspace.PRIVATE_LOCK && this.workspaceIdMapping &&
      args[0] !== this.workspaceIdMapping.localId
    if (channel === RPC_CHANNELS.workspace.PRIVATE_LOCK && typeof args[0] === 'string') {
      if (typeof args[1] === 'string') {
        const grant = this.privateUnlockGrants.get(args[1])
        if (grant?.localWorkspaceId === args[0]) await this.lockPrivateGrant(grant)
        return
      }
      const grant = this.privateUnlockConnections.get(args[0])
      if (grant) {
        await this.lockPrivateGrant(grant)
        return
      }
    }
    const isLocal = locksOtherWorkspace || isLocalOnly(channel)
    const target = isLocal ? this.localClient : this.workspaceClient

    // Translate local workspace IDs → remote workspace IDs for remote-routed calls.
    // RPC handlers receive workspaceId as a method argument (not from connection context).
    // When routing to a remote server, the renderer's local workspace ID must be replaced
    // with the server's workspace ID so the handler can resolve the workspace.
    // Handles both top-level string args (e.g., getSkills(workspaceId)) and
    // object args with a workspaceId property (e.g., testAutomation({ workspaceId, ... })).
    const translatedArgs = (!isLocal && this.workspaceIdMapping)
      ? args.map(arg => {
          if (arg === this.workspaceIdMapping!.localId) return this.workspaceIdMapping!.remoteId
          if (arg && typeof arg === 'object' && 'workspaceId' in arg && arg.workspaceId === this.workspaceIdMapping!.localId) {
            return { ...arg, workspaceId: this.workspaceIdMapping!.remoteId }
          }
          return arg
        })
      : args

    const result = await target.invoke(channel, ...translatedArgs)

    if (channel === RPC_CHANNELS.workspace.PRIVATE_UNLOCK && result?.ok === true &&
        typeof args[0] === 'string' && typeof translatedArgs[0] === 'string') {
      if (this.retiredWorkspaceClients.has(target)) throw new Error('Workspace connection changed during Private unlock')
      const previous = this.privateUnlockConnections.get(args[0])
      if (previous?.client === target && previous.workspaceId === translatedArgs[0]) {
        this.privateUnlockGrants.delete(previous.id)
      }
      const grant = {
        id: randomUUID(),
        client: target,
        localWorkspaceId: args[0],
        workspaceId: translatedArgs[0],
      }
      this.privateUnlockConnections.set(args[0], grant)
      this.privateUnlockGrants.set(grant.id, grant)
      return { ...result, lockGrantId: grant.id }
    }

    return result
  }

  private async lockPrivateGrant(grant: PrivateUnlockGrant): Promise<void> {
    if (!this.retiredWorkspaceClients.has(grant.client)) {
      try {
        await grant.client.invoke(RPC_CHANNELS.workspace.PRIVATE_LOCK, grant.workspaceId)
      } catch (error) {
        // Closing a replaced mirror can reject this in-flight request. That
        // exact client has been destroyed and cannot resume its unlock.
        if (!this.retiredWorkspaceClients.has(grant.client)) throw error
      }
    }
    this.privateUnlockGrants.delete(grant.id)
    if (this.privateUnlockConnections.get(grant.localWorkspaceId) === grant) {
      this.privateUnlockConnections.delete(grant.localWorkspaceId)
    }
  }

  on(channel: string, callback: (...args: any[]) => void): () => void {
    if (isLocalOnly(channel)) {
      return this.localClient.on(channel, callback)
    }

    // REMOTE_ELIGIBLE — subscribe on workspaceClient and track for re-subscription
    const unsub = this.workspaceClient.on(channel, callback)

    let set = this.remoteListeners.get(channel)
    if (!set) {
      set = new Set()
      this.remoteListeners.set(channel, set)
    }
    const entry: ListenerEntry = { callback, unsub }
    set.add(entry)

    return () => {
      entry.unsub()
      set!.delete(entry)
      if (set!.size === 0) this.remoteListeners.delete(channel)
    }
  }

  handleCapability(channel: string, handler: (...args: any[]) => Promise<any> | any): void {
    this.registerCapability(channel, () => handler)
  }

  /**
   * Like `handleCapability`, but the handler's first argument is the underlying client the
   * request came in on (local or workspace server), so it can say which server is asking.
   */
  handleCapabilityFrom(
    channel: string,
    handler: (source: WsRpcClient, ...args: any[]) => Promise<any> | any,
  ): void {
    this.registerCapability(channel, (client) => (...args: any[]) => handler(client, ...args))
  }

  private registerCapability(channel: string, make: (client: WsRpcClient) => (...args: any[]) => Promise<any> | any): void {
    this.capabilities.set(channel, make)
    // Register on both clients — either server can invoke capabilities
    this.localClient.handleCapability(channel, make(this.localClient))
    if (this.workspaceClient !== this.localClient) {
      this.workspaceClient.handleCapability(channel, make(this.workspaceClient))
    }
  }

  // -------------------------------------------------------------------------
  // Extended interface (used by bootstrap / build-api)
  // -------------------------------------------------------------------------

  isChannelAvailable(channel: string): boolean {
    const target = isLocalOnly(channel) ? this.localClient : this.workspaceClient
    return target.isChannelAvailable(channel)
  }

  getConnectionState(): TransportConnectionState {
    const state = this.workspaceClient.getConnectionState()
    const mapping = this.workspaceIdMapping
    const workspaceId = mapping
      ? mapping.remoteId === state.nativeSetupWorkspaceId ? mapping.localId : undefined
      : this.workspaceClient === this.localClient ? state.nativeSetupWorkspaceId : undefined
    const attachment = this.nativeRouteKnown && !this.workspaceSwitches && workspaceId && state.nativeSetupAttachment
      ? `${this.nativeRouteGeneration}:${state.nativeSetupAttachment}` : undefined
    return { ...state, nativeSetupAttachment: attachment, nativeSetupWorkspaceId: attachment ? workspaceId : undefined }
  }

  async invokeInNativeSetupAttachment(attachment: string, channel: string, ...args: unknown[]): Promise<any> {
    if (!attachment || this.getConnectionState().nativeSetupAttachment !== attachment) {
      throw staleWorkspaceAttachment()
    }
    const client = this.workspaceClient
    const socketAttachment = client.getConnectionState().nativeSetupAttachment
    if (!socketAttachment) throw staleWorkspaceAttachment()
    if (Object.values(PRIVACY_CHANNELS).some(value => value === channel) || channel === RPC_CHANNELS.sessions.CREATE) {
      const visibleWorkspace = this.getConnectionState().nativeSetupWorkspaceId
      if (!visibleWorkspace || args[0] !== visibleWorkspace) throw staleWorkspaceAttachment()
      if (this.workspaceIdMapping) args[0] = this.workspaceIdMapping.remoteId
    }
    try {
      return await client.invokeInNativeSetupAttachment(socketAttachment, channel, ...args)
    } finally {
      if (this.getConnectionState().nativeSetupAttachment !== attachment) throw staleWorkspaceAttachment()
    }
  }

  localInstallerWorkspace(attachment: string): string | undefined {
    if (!attachment || this.workspaceClient !== this.localClient || this.workspaceIdMapping) return
    const state = this.getConnectionState()
    if (state.status === 'connected' && attachment === state.nativeSetupAttachment) {
      return state.nativeSetupWorkspaceId
    }
  }

  onConnectionStateChanged(callback: (state: TransportConnectionState) => void): () => void {
    this.connectionStateListeners.add(callback)
    callback(this.getConnectionState())
    return () => { this.connectionStateListeners.delete(callback) }
  }

  reconnectNow(): void {
    this.workspaceClient.reconnectNow()
  }

  /**
   * Tear the whole connection down: drop every listener and capability handler and destroy both
   * sockets. Used when the window that owns this client goes away.
   */
  destroy(): void {
    this.connectionStateUnsub?.()
    this.connectionStateUnsub = null
    this.connectionStateListeners.clear()
    for (const entries of this.remoteListeners.values()) {
      for (const entry of entries) entry.unsub()
    }
    this.remoteListeners.clear()
    this.capabilities.clear()
    this.privateUnlockConnections.clear()
    this.privateUnlockGrants.clear()
    if (this.workspaceClient !== this.localClient) {
      this.retiredWorkspaceClients.add(this.workspaceClient)
      this.workspaceClient.destroy()
    }
    this.localClient.destroy()
  }

  // -------------------------------------------------------------------------
  // Workspace switch
  // -------------------------------------------------------------------------

  private async switchWorkspace(args: unknown[]): Promise<unknown> {
    this.workspaceSwitches++
    this.nativeRouteGeneration++
    this.nativeRouteKnown = false
    this.emitConnectionState()
    try {
      const result: WorkspaceSwitchResult | undefined = await this.localClient.invoke(RPC_CHANNELS.window.SWITCH_WORKSPACE, ...args)
      if (result) this.handleWorkspaceSwitch(result)
      this.nativeRouteKnown = !!result && result.workspaceId === args[0]
      return result
    } catch (error) {
      this.nativeRouteKnown = false
      throw error
    } finally {
      this.workspaceSwitches--
      this.emitConnectionState()
    }
  }

  private handleWorkspaceSwitch(result: WorkspaceSwitchResult): void {
    if (!result) return

    if (result.remoteServer && this.clientFactory) {
      // Remote workspace — set up ID mapping and create + connect new client
      const newClient = this.clientFactory(result.remoteServer, result.workspaceId)
      this.setWorkspaceMapping(result.workspaceId, result.remoteServer.remoteWorkspaceId)
      newClient.connect()
      this.swapWorkspaceClient(newClient)
    } else if (!result.remoteServer && this.workspaceClient !== this.localClient) {
      // Switching to local workspace — clear mapping and revert to local client
      this.clearWorkspaceMapping()
      this.swapWorkspaceClient(this.localClient)
    }
  }

  private swapWorkspaceClient(newClient: WsRpcClient): void {
    const old = this.workspaceClient
    this.workspaceClient = newClient

    // Re-register capabilities on new client
    for (const [channel, make] of this.capabilities) {
      newClient.handleCapability(channel, make(newClient))
    }

    // Re-subscribe REMOTE_ELIGIBLE listeners (make-before-break:
    // subscribe on new first, then unsubscribe from old)
    for (const [channel, entries] of this.remoteListeners) {
      for (const entry of entries) {
        const oldUnsub = entry.unsub
        entry.unsub = newClient.on(channel, entry.callback)
        oldUnsub()
      }
    }

    // Rebind connection state delegation
    this.bindConnectionState()

    // Destroy old client (unless it's the local client or same as new)
    if (old !== this.localClient && old !== newClient) {
      old.destroy()
      this.retiredWorkspaceClients.add(old)
      for (const [id, grant] of this.privateUnlockGrants) {
        if (grant.client === old) this.privateUnlockGrants.delete(id)
      }
    }

    // Emit synthetic stale reconnect once the new client connects.
    // Workspace switches create a brand-new client (not a reconnect), so
    // __transport:reconnected never fires naturally. This triggers the App's
    // stale recovery logic to refresh sessions that changed while no client
    // was watching this workspace.
    if (newClient !== this.localClient) {
      // `let` + optional-chaining: onConnectionStateChanged can fire its
      // callback synchronously when the new client is already connected, which
      // would put `unsub` in the TDZ if declared `const`.
      let unsub: (() => void) | undefined
      unsub = newClient.onConnectionStateChanged((state) => {
        if (state.status === 'connected') {
          unsub?.()
          newClient.emitReconnected(true)
        }
      })
    }
  }

  private bindConnectionState(): void {
    this.connectionStateUnsub?.()
    this.connectionStateUnsub = this.workspaceClient.onConnectionStateChanged(() => this.emitConnectionState())
  }

  private emitConnectionState(): void {
    const snapshot = this.getConnectionState()
    for (const cb of this.connectionStateListeners) {
      try { cb(snapshot) } catch { /* listener errors must not break transport */ }
    }
  }
}
