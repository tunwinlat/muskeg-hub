import { useEffect, useRef } from 'react'
import { createPrivateRelockController } from '@/lib/private-relock'

const ACTIVITY_EVENTS = ['keydown', 'pointerdown', 'pointermove', 'wheel', 'touchstart'] as const

/**
 * While `active` (some workspace's Private list is unlocked in this window), relocks it after the
 * window has been hidden past a grace period or idle for a while. `onRelock` should use the same
 * lock path as leaving the Private list, so the server drops its unlock for this connection and
 * the window purges what it holds (see AppShell).
 */
export function usePrivateRelock(active: boolean, onRelock: () => void): void {
  const onRelockRef = useRef(onRelock)
  useEffect(() => { onRelockRef.current = onRelock }, [onRelock])

  useEffect(() => {
    if (!active) return
    const controller = createPrivateRelockController({ onRelock: () => onRelockRef.current() })
    const onActivity = () => controller.activity()
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') controller.hidden()
      else controller.visible()
    }
    if (document.visibilityState === 'hidden') controller.hidden()
    for (const type of ACTIVITY_EVENTS) window.addEventListener(type, onActivity, { passive: true, capture: true })
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      controller.dispose()
      for (const type of ACTIVITY_EVENTS) window.removeEventListener(type, onActivity, { capture: true })
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [active])
}
