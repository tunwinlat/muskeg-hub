/**
 * `ipcMain` handlers that check who is calling.
 *
 * Every direct-IPC channel in main (`ipcMain.handle` / `.on`) goes through this module, so the
 * sender check from the renderer transport (`renderer-transport/sender-validation.ts`: a
 * webContents this app created, its top-level frame, showing one of the app's own pages) applies
 * to all of them. A frame inside a page (Pages render untrusted HTML in iframes), a webContents
 * the app didn't create for that purpose, or a window navigated away from the app is refused.
 *
 * Each channel names a {@link SenderPolicy}: the webContents that may call it. A channel that
 * only one kind of window has a reason to call is limited to that kind, so a compromised Crafty
 * page can't change server settings and a main window can't drive the Crafty panel.
 *
 * `__tests__/trusted-ipc-scan.test.ts` fails on any bare `ipcMain.handle` or `.on` outside this
 * module (and the renderer transport manager, which runs the same check itself).
 *
 * This module has no `electron` import, so tests pass fakes.
 */

import { validateRendererSender, type SenderCheck } from './renderer-transport/sender-validation'
import type { IpcEventLike, IpcMainLike, TransportLogger } from './renderer-transport/types'

/**
 * Which windows may call a channel:
 * - `main-window`: a main app window (settings, workspaces, the session menu). Not Crafty.
 * - `app-window`: a main window or the Crafty window (the few calls both make).
 * - `crafty-window`: the Crafty window only.
 */
export type SenderPolicy = 'main-window' | 'app-window' | 'crafty-window'

/** What a custom policy sees besides the event: the call's arguments and the app-URL test. */
export interface SenderPolicyContext {
  args: unknown[]
  isAppUrl(url: string): boolean
}

/** For channels called from some other webContents (the browser pane's toolbar view). */
export type CustomSenderPolicy = (event: IpcEventLike, context: SenderPolicyContext) => SenderCheck

export interface TrustedIpcDeps {
  ipcMain: IpcMainLike
  /** True for the webContents of a main app window. Read per message: windows come and go. */
  isMainWindowWebContents(webContentsId: number): boolean
  /** True for the Crafty window's webContents. */
  isCraftyWebContents(webContentsId: number): boolean
  /** True for the app's own renderer pages (see `renderer-url.ts`). */
  isAppUrl(url: string): boolean
  log: Pick<TransportLogger, 'warn'>
}

export interface TrustedIpc {
  /** `ipcMain.handle`: a refused call rejects with `Untrusted IPC sender` and never runs `listener`. */
  handle(
    channel: string,
    policy: SenderPolicy | CustomSenderPolicy,
    listener: (event: any, ...args: any[]) => unknown,
  ): void
  /** `ipcMain.on`: a refused message is dropped. A synchronous caller is answered with `undefined`. */
  on(
    channel: string,
    policy: SenderPolicy | CustomSenderPolicy,
    listener: (event: any, ...args: any[]) => void,
  ): void
}

export const UNTRUSTED_IPC_SENDER = 'Untrusted IPC sender'

export function createTrustedIpc(deps: TrustedIpcDeps): TrustedIpc {
  const check = (policy: SenderPolicy | CustomSenderPolicy, event: IpcEventLike, args: unknown[]): SenderCheck => {
    if (typeof policy === 'function') {
      try {
        return policy(event, { args, isAppUrl: deps.isAppUrl })
      } catch {
        return { ok: false, reason: 'policy failed' }
      }
    }
    switch (policy) {
      case 'main-window':
        return validateRendererSender(event, deps.isMainWindowWebContents, deps.isAppUrl)
      case 'app-window':
        return validateRendererSender(
          event,
          (id) => deps.isMainWindowWebContents(id) || deps.isCraftyWebContents(id),
          deps.isAppUrl,
        )
      case 'crafty-window':
        return validateRendererSender(event, deps.isCraftyWebContents, deps.isAppUrl)
      default:
        // An unknown policy name (a typo, a cast) refuses everything
        return { ok: false, reason: 'unknown sender policy' }
    }
  }

  const refuse = (channel: string, reason: string): void => {
    deps.log.warn(`[ipc] Refused ${channel}: ${reason}`)
  }

  return {
    handle(channel, policy, listener) {
      deps.ipcMain.handle(channel, (event: IpcEventLike, ...args: unknown[]) => {
        const result = check(policy, event, args)
        if (!result.ok) {
          refuse(channel, result.reason)
          throw new Error(UNTRUSTED_IPC_SENDER)
        }
        return listener(event, ...args)
      })
    },
    on(channel, policy, listener) {
      deps.ipcMain.on(channel, (event: IpcEventLike, ...args: unknown[]) => {
        const result = check(policy, event, args)
        if (!result.ok) {
          refuse(channel, result.reason)
          // A `sendSync` caller blocks until `returnValue` is set: answer it, or it hangs
          event.returnValue = undefined
          return
        }
        listener(event, ...args)
      })
    },
  }
}
