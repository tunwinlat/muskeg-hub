/**
 * When an unlocked Private list locks again by itself (#40): after the window has been hidden for
 * a grace period (a quick app switch doesn't count), and after a stretch without input. Pure
 * timing logic, so it can be tested with fake timers; `usePrivateRelock` connects it to the DOM.
 */

/** How long the tab or window stays unlocked after it is hidden. */
export const PRIVATE_HIDDEN_GRACE_MS = 30_000
/** How long Private stays unlocked without any input. */
export const PRIVATE_IDLE_TIMEOUT_MS = 10 * 60_000
/** Input resets the idle timer at most this often (mouse moves fire constantly). */
export const PRIVATE_ACTIVITY_THROTTLE_MS = 1_000

export interface PrivateRelockOptions {
  onRelock: () => void
  hiddenGraceMs?: number
  idleTimeoutMs?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

export interface PrivateRelockController {
  /** Input happened (key, pointer, touch, wheel). */
  activity(): void
  /** The window or tab became hidden (`visibilityState === 'hidden'`). */
  hidden(): void
  /** The window or tab is visible again. Relocks first when the timers were frozen past their limit. */
  visible(): void
  /** Stop all timers. No relock fires after this. */
  dispose(): void
}

export function createPrivateRelockController(options: PrivateRelockOptions): PrivateRelockController {
  const hiddenGraceMs = options.hiddenGraceMs ?? PRIVATE_HIDDEN_GRACE_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? PRIVATE_IDLE_TIMEOUT_MS
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let disposed = false
  let idleTimer: unknown = null
  let hiddenTimer: unknown = null
  let lastActivity = now()
  let lastArmed = lastActivity
  let hiddenAt: number | null = null

  const relock = () => {
    if (disposed) return
    dispose()
    options.onRelock()
  }

  const armIdle = () => {
    if (idleTimer !== null) clearTimer(idleTimer)
    lastArmed = now()
    idleTimer = setTimer(relock, idleTimeoutMs)
  }

  function dispose() {
    disposed = true
    if (idleTimer !== null) clearTimer(idleTimer)
    if (hiddenTimer !== null) clearTimer(hiddenTimer)
    idleTimer = null
    hiddenTimer = null
  }

  armIdle()

  return {
    activity() {
      if (disposed) return
      const t = now()
      lastActivity = t
      // Re-arming on every event is wasteful; once a second is precise enough for a 10-minute timeout
      if (t - lastArmed >= PRIVATE_ACTIVITY_THROTTLE_MS) armIdle()
    },
    hidden() {
      if (disposed || hiddenAt !== null) return
      hiddenAt = now()
      hiddenTimer = setTimer(relock, hiddenGraceMs)
    },
    visible() {
      if (disposed) return
      const t = now()
      const wasHiddenAt = hiddenAt
      hiddenAt = null
      if (hiddenTimer !== null) clearTimer(hiddenTimer)
      hiddenTimer = null
      // Timers of a hidden or sleeping page can be frozen: judge by the clock instead
      if ((wasHiddenAt !== null && t - wasHiddenAt >= hiddenGraceMs) || t - lastActivity >= idleTimeoutMs) {
        relock()
        return
      }
      lastActivity = t
      armIdle()
    },
    dispose,
  }
}
