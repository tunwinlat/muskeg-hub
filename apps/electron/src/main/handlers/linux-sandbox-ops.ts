/**
 * Fixed IPC for the Linux sandbox section of App settings (#117).
 *
 * Two channels, neither takes an argument:
 *
 *  - `linuxSandbox:getStatus`    how this process started (sandboxed or not, and why) and whether the
 *                                 "always continue without the sandbox" choice is saved.
 *  - `linuxSandbox:revokeAlways` delete that saved choice, so the next start asks again.
 *
 * The renderer can't pass a path or set the marker: main owns the path, and there is no channel that
 * writes it. Each handler checks the sender first (a top-level frame of a main app window showing one of
 * the app's own pages, the same check as `remote-server-ops.ts`) and refuses any extra argument.
 */

import type { LinuxSandboxStatus, RevokeResult } from '../linux-sandbox'
import { validateRendererSender, type SenderCheck } from '../renderer-transport/sender-validation'
import type { IpcEventLike } from '../renderer-transport/types'
import type { TrustedIpc } from '../trusted-ipc'

export const LINUX_SANDBOX_IPC = {
  GET_STATUS: 'linuxSandbox:getStatus',
  REVOKE_ALWAYS: 'linuxSandbox:revokeAlways',
} as const

export interface LinuxSandboxOpsDeps {
  getStatus(): LinuxSandboxStatus
  revokeAlways(): RevokeResult
  /** Returns a failed check when the event isn't from a trusted renderer. */
  checkSender(event: IpcEventLike): SenderCheck
}

function guard(deps: LinuxSandboxOpsDeps, event: IpcEventLike, args: unknown[]): void {
  const check = deps.checkSender(event)
  if (!check.ok) throw new Error(`Untrusted sender: ${check.reason}`)
  if (args.length > 0) throw new Error('This operation takes no arguments')
}

export function getLinuxSandboxStatusOp(deps: LinuxSandboxOpsDeps, event: IpcEventLike, ...args: unknown[]): LinuxSandboxStatus {
  guard(deps, event, args)
  return deps.getStatus()
}

export function revokeLinuxSandboxAlwaysOp(deps: LinuxSandboxOpsDeps, event: IpcEventLike, ...args: unknown[]): RevokeResult {
  guard(deps, event, args)
  return deps.revokeAlways()
}

export function registerLinuxSandboxOps(ipc: TrustedIpc, deps: LinuxSandboxOpsDeps): void {
  // Only the App settings page (a main window) calls these. The wrapper refuses a bad sender first;
  // each operation checks again through `deps.checkSender`.
  ipc.handle(LINUX_SANDBOX_IPC.GET_STATUS, 'main-window', (event, ...args: unknown[]) => getLinuxSandboxStatusOp(deps, event, ...args))
  ipc.handle(LINUX_SANDBOX_IPC.REVOKE_ALWAYS, 'main-window', (event, ...args: unknown[]) => revokeLinuxSandboxAlwaysOp(deps, event, ...args))
}

/** Sender check: main app windows only (not the Crafty window, a Pages iframe or a navigated-away page). */
export function createLinuxSandboxSenderCheck(
  isMainWindowWebContents: (webContentsId: number) => boolean,
  isAppUrl: (url: string) => boolean,
): (event: IpcEventLike) => SenderCheck {
  return (event) => validateRendererSender(event, isMainWindowWebContents, isAppUrl)
}
