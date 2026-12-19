/** A `TrustedIpc` over a fake `ipcMain`, with fake window ids, for tests of the IPC handlers. */

import { createTrustedIpc, type TrustedIpc } from '../trusted-ipc'
import { FakeIpcMain, isTestAppUrl, silentLog } from '../renderer-transport/__tests__/fakes'

export const MAIN_WINDOW_ID = 7
export const CRAFTY_WINDOW_ID = 8

export interface TrustedIpcHarness {
  ipc: TrustedIpc
  fake: FakeIpcMain
  log: ReturnType<typeof silentLog>
  mainWindowIds: Set<number>
  craftyWindowIds: Set<number>
}

export function trustedIpcHarness(): TrustedIpcHarness {
  const fake = new FakeIpcMain()
  const log = silentLog()
  const mainWindowIds = new Set([MAIN_WINDOW_ID])
  const craftyWindowIds = new Set([CRAFTY_WINDOW_ID])
  const ipc = createTrustedIpc({
    ipcMain: fake,
    isMainWindowWebContents: (id) => mainWindowIds.has(id),
    isCraftyWebContents: (id) => craftyWindowIds.has(id),
    isAppUrl: isTestAppUrl,
    log,
  })
  return { ipc, fake, log, mainWindowIds, craftyWindowIds }
}
