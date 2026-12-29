import type { PlatformServices } from '../runtime/platform'
import type { ISessionManager } from './session-manager-interface'
import type { IOAuthFlowStore } from './oauth-flow-store-interface'
import type { IBrowserPaneManager } from './browser-pane-manager-interface'
import type { IWindowManager } from './window-manager-interface'
import type { IMessagingGatewayRegistry } from './messaging-registry-interface'
import type { PrivateUnlockStore } from '../sessions/private-access'

/**
 * Generic handler dependency bag.
 * Concrete hosts specialize these generics to their runtime implementations.
 *
 * TSessionManager defaults to ISessionManager, TOAuthFlowStore
 * defaults to IOAuthFlowStore, TWindowManager defaults to IWindowManager,
 * and TBrowserPaneManager defaults to IBrowserPaneManager so core handlers
 * get typed access without specialization.  Electron narrows all to their
 * concrete implementations.
 */
export interface HandlerDeps<
  TSessionManager extends ISessionManager = ISessionManager,
  TOAuthFlowStore extends IOAuthFlowStore = IOAuthFlowStore,
  TWindowManager extends IWindowManager = IWindowManager,
  TBrowserPaneManager extends IBrowserPaneManager = IBrowserPaneManager,
> {
  sessionManager: TSessionManager
  platform: PlatformServices
  windowManager?: TWindowManager
  browserPaneManager?: TBrowserPaneManager
  oauthFlowStore: TOAuthFlowStore
  /**
   * The Web UI's source-OAuth redirect URI: `CRAFT_WEBUI_PUBLIC_URL` + `/api/oauth/callback`.
   * Unset when the server has no public Web UI origin; Web UI sign-ins are then refused.
   */
  webOAuthCallbackUrl?: string
  messagingRegistry?: IMessagingGatewayRegistry
  /** Per-connection Private unlock state; defaults to the process-wide store (tests inject their own). */
  privateUnlocks?: PrivateUnlockStore
  /** Match the authenticated connection of a main window through the host's trusted IPC transport. */
  ownsLocalNativeSetupConnection?(webContentsId: number, clientId: string, workspaceId: string): boolean
}
