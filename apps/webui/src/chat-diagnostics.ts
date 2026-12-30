/** Browser-local, content-free diagnostics. Loaded only after explicit URL opt-in. */
export const eventNames = ['pointerdown', 'pointerup', 'pointercancel', 'touchstart', 'touchend', 'touchcancel', 'focusin', 'focusout', 'input', 'scroll', 'online', 'offline'] as const
export type EventName = typeof eventNames[number]

export function createCounters() {
  const counters = Object.fromEntries(eventNames.map(name => [name, 0])) as Record<EventName, number>
  return {
    increment(name: EventName) { counters[name] = Math.min(counters[name] + 1, 9999) },
    snapshot() { return { ...counters } },
    clear() { for (const name of eventNames) counters[name] = 0 },
  }
}

const statuses = ['idle', 'connecting', 'connected', 'reconnecting', 'disconnected', 'failed'] as const
export function projectTransportStatus(value: unknown): typeof statuses[number] | 'unknown' {
  return statuses.find(status => status === value) ?? 'unknown'
}
let transportStatus: ReturnType<typeof projectTransportStatus> = 'unknown'
let unsubscribe: (() => void) | undefined
let recordTransition: (() => void) | undefined
let stopped = false
export function bindDiagnosticTransport(client: { getConnectionState(): { status: unknown }, onConnectionStateChanged(cb: (state: { status: unknown }) => void): () => void }) {
  if (stopped) return
  unsubscribe?.()
  transportStatus = projectTransportStatus(client.getConnectionState().status)
  recordTransition?.()
  unsubscribe = client.onConnectionStateChanged(state => { transportStatus = projectTransportStatus(state.status); recordTransition?.() })
}

export function installChatDiagnostics() {
  const counters = createCounters()
  const panel = document.createElement('details')
  panel.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top, 0px) + 72px);right:0;pointer-events:auto;z-index:2147483647;background:#fff;color:#111;border:1px solid #777;border-radius:6px;font:14px sans-serif;max-width:90vw;max-height:60vh;overflow:auto'
  const summary = document.createElement('summary')
  summary.textContent = 'Chat diagnostics'
  summary.style.cssText = 'cursor:pointer;padding:6px'
  const button = document.createElement('button')
  button.textContent = 'Capture snapshot'
  button.style.cssText = 'padding:8px;margin:6px'
  const stop = document.createElement('button')
  stop.textContent = 'Stop and clear'
  stop.style.cssText = 'padding:8px;margin:6px'
  const output = document.createElement('textarea')
  output.setAttribute('aria-label', 'Diagnostic snapshot, select and copy to share')
  output.readOnly = true
  output.rows = 10
  output.style.cssText = 'display:block;width: min(80vw, 360px);margin:6px;color:#111;background:#fff'
  panel.append(summary, button, stop, output)
  document.body.append(panel)
  let focusBeforePanel: Element | null = null
  const controller = new AbortController()
  const signal = controller.signal
  // Only fixed categories and booleans enter this bounded in-memory history.
  const history: ReturnType<typeof sampleState>[] = []
  function sampleState() {
    const active = document.activeElement
    const chats = document.querySelectorAll('[data-focus-zone="chat"]')
    const chat = chats.length === 1 ? chats[0]! : null
    const composer = chat?.querySelector('[data-tutorial="chat-input"]')
    const focus = !active || active === document.body ? 'none'
      : panel.contains(active) ? 'panel'
      : composer?.contains(active) ? 'composer'
      : chat?.contains(active) ? 'chat' : 'other'
    const scroll = (element: Element) => {
      const style = getComputedStyle(element)
      const overflow = (value: string) => value === 'hidden' || value === 'clip' ? 'locked' : value === 'auto' || value === 'scroll' ? 'scrollable' : 'other'
      return { overflowX: overflow(style.overflowX), overflowY: overflow(style.overflowY), rangeX: element.scrollWidth > element.clientWidth, rangeY: element.scrollHeight > element.clientHeight }
    }
    return {
      transportStatus, focus,
      modal: !!document.querySelector('dialog[open], [aria-modal="true"]'),
      menu: !!document.querySelector('[role="menu"]'),
      bodyPointerLocked: getComputedStyle(document.body).pointerEvents === 'none',
      browserPointerLocked: !!document.pointerLockElement,
      bodyInert: document.body.inert,
      rootInert: !!document.getElementById('root')?.closest('[inert]'),
      bodyScroll: scroll(document.body), viewportScroll: scroll(document.documentElement),
      chatScroll: (() => {
        const viewports = chat?.querySelectorAll('[data-radix-scroll-area-viewport]')
        return viewports?.length === 1 ? scroll(viewports[0]!) : null
      })(),
    }
  }
  function record() {
    const next = sampleState()
    if (JSON.stringify(history[history.length - 1]) === JSON.stringify(next)) return
    history.push(next)
    if (history.length > 32) history.shift()
  }
  recordTransition = record
  record()
  // Attribute/child changes capture overlays and locks before dismissal; polling also catches
  // stylesheet and viewport changes. Neither stores DOM objects or mutation contents.
  let pending: number | undefined
  const observer = new MutationObserver(() => {
    if (pending === undefined) pending = window.setTimeout(() => { pending = undefined; record() }, 100)
  })
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['style', 'class', 'inert', 'open', 'aria-modal', 'role'] })
  const interval = window.setInterval(record, 500)
  window.addEventListener('resize', record, { passive: true, signal })
  document.addEventListener('focusin', record, { capture: true, signal })
  document.addEventListener('focusout', () => { if (!signal.aborted) record() }, { capture: true, signal })
  document.addEventListener('pointerlockchange', record, { signal })
  function clear() {
    stopped = true
    controller.abort()
    observer.disconnect()
    window.clearInterval(interval)
    window.clearTimeout(pending)
    recordTransition = undefined
    unsubscribe?.()
    unsubscribe = undefined
    history.length = 0
    counters.clear()
    transportStatus = 'unknown'
    focusBeforePanel = null
    output.value = ''
    button.disabled = true
    stop.disabled = true
  }
  stop.addEventListener('click', clear, { signal })
  window.addEventListener('pagehide', clear, { once: true, signal })
  panel.addEventListener('pointerdown', () => {
    const active = document.activeElement
    if (active instanceof Element && !panel.contains(active)) focusBeforePanel = active
  }, { capture: true, signal })
  panel.addEventListener('focusin', event => {
    const previous = event.relatedTarget
    if (previous instanceof Element && !panel.contains(previous)) focusBeforePanel = previous
    else if (!panel.contains(previous as Node | null)) focusBeforePanel = null
  }, { capture: true, signal })
  for (const name of eventNames) {
    const target = name === 'online' || name === 'offline' ? window : document
    target.addEventListener(name, event => {
      if (name === 'online' || name === 'offline') { counters.increment(name); return }
      const chat = document.querySelector('[data-focus-zone="chat"]')
      if (event.target instanceof Node && chat?.contains(event.target) && !panel.contains(event.target)) counters.increment(name)
    }, { capture: true, passive: true, signal })
  }
  button.addEventListener('click', () => {
    record()
    const chats = document.querySelectorAll('[data-focus-zone="chat"]')
    const chat = chats.length === 1 ? chats[0]! : null
    const composer = chat?.querySelector('[data-tutorial="chat-input"]')
    const selector = 'textarea, input, [contenteditable]'
    const editable = composer?.matches(selector) ? composer : composer?.querySelector(selector)
    const canEdit = editable instanceof HTMLElement && !editable.closest('[inert]') && editable.getAttribute('aria-disabled') !== 'true' && editable.getAttribute('aria-readonly') !== 'true' && (
      editable instanceof HTMLInputElement || editable instanceof HTMLTextAreaElement
        ? !editable.matches(':disabled') && !editable.readOnly
        : editable.isContentEditable
    )
    const state = (element: Element | null) => element ? {
      pointerEvents: getComputedStyle(element).pointerEvents,
      inert: !!element.closest('[inert]'),
    } : null
    output.value = JSON.stringify({
      version: 2,
      online: navigator.onLine, transportStatus,
      events: counters.snapshot(),
      body: state(document.body), root: state(document.getElementById('root')), chat: state(chat),
      modalCount: Math.min(document.querySelectorAll('dialog[open], [aria-modal="true"]').length, 9999),
      viewport: { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight), visualWidth: Math.round(window.visualViewport?.width ?? window.innerWidth), visualHeight: Math.round(window.visualViewport?.height ?? window.innerHeight) },
      composer: { present: !!editable, focusedBeforePanel: !!editable && (editable === focusBeforePanel || editable.contains(focusBeforePanel)), editable: canEdit },
      history,
    }, null, 2)
    output.focus()
    output.select()
  }, { signal })
}
