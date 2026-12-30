/**
 * Shapes shared by the main-process transport host modules. The `*Like` interfaces are the
 * slices of Electron objects they use, so tests can pass fakes.
 */

import type { RpcClient } from '@craft-agent/server-core/transport'
import type { TransportConnectionState } from '@craft-agent/server-core/transport'

/** The connection surface the renderer's API needs, held in main. */
export interface TransportClient extends RpcClient {
  invokeInNativeSetupAttachment?(attachment: string, channel: string, ...args: unknown[]): Promise<unknown>
  isChannelAvailable(channel: string): boolean
  getConnectionState(): TransportConnectionState
  onConnectionStateChanged(callback: (state: TransportConnectionState) => void): () => void
  reconnectNow(): void
}

/** A built connection plus what the host needs to watch and tear it down. */
export interface TransportHandle {
  client: TransportClient
  /** True for a thin client of a remote server (CRAFT_SERVER_URL). */
  isClientOnly: boolean
  /** Workspace last attached on this physical thin-client connection. */
  getAttachedWorkspace?(): Promise<{ workspaceId: string; revision: string | number } | null>
  ownsLocalConnection?(clientId: string): boolean
  /** Current workspace of a managed window attached to the embedded server. */
  localInstallerWorkspace?(attachment: string): string | undefined
  /** Fires whenever a connection that can change `isChannelAvailable` changes state. */
  onAvailabilityMayChange(callback: () => void): () => void
  /** Immediately retire link capability snapshots while other flows drain. */
  retireLinkCapabilities?(): void
  /** Disconnect every socket and drop every handler. */
  destroy(): void
}

export interface FrameLike {
  /** null for the top-level frame */
  parent: unknown | null
  /** The URL the frame currently shows. */
  url?: string
  processId?: number
  routingId?: number
}

export interface WebContentsLike {
  id: number
  mainFrame?: FrameLike
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
  once(event: string, listener: (...args: any[]) => void): unknown
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
}

export interface IpcEventLike {
  sender: WebContentsLike
  senderFrame?: FrameLike | null
  returnValue?: unknown
}

export interface IpcMainLike {
  on(channel: string, listener: (event: any, ...args: any[]) => void): unknown
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): unknown
  removeListener?(channel: string, listener: (...args: any[]) => void): unknown
  removeHandler?(channel: string): unknown
}

export interface TransportLogger {
  info(message: string, ...context: unknown[]): void
  warn(message: string, ...context: unknown[]): void
  error(message: string, ...context: unknown[]): void
}
