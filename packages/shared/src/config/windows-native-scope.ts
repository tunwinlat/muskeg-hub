import { randomUUID } from 'node:crypto'

let instance: string | undefined
let revision = 0n
let changing = 0
let controller: AbortController | undefined

/** Capture the host's current workspace and Private policy for a native Windows turn. */
export function getWindowsNativeScopePolicy() {
  if (process.platform === 'win32') return getNativeScopePolicy()
}

/** Current workspace and Private policy revision for host-owned operations. */
export function getNativeScopePolicy() {
  if (changing) return
  instance ??= randomUUID()
  controller ??= new AbortController()
  return { generation: `${instance}:${revision}`, signal: controller.signal }
}

/** Invalidate existing grants before publishing a change and block admission until it settles. */
export function beginWindowsNativeScopeChange(): () => void {
  changing++
  revision++
  const previous = controller
  controller = undefined
  previous?.abort()
  let finished = false
  return () => {
    if (finished) return
    finished = true
    changing--
  }
}
