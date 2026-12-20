/** Browser-local, content-free diagnostics. Loaded only after explicit URL opt-in. */
export const eventNames = ['pointerdown', 'pointerup', 'pointercancel', 'touchstart', 'touchend', 'touchcancel', 'focusin', 'focusout', 'input', 'scroll', 'online', 'offline'] as const
export type EventName = typeof eventNames[number]

export function createCounters() {
  const counters = Object.fromEntries(eventNames.map(name => [name, 0])) as Record<EventName, number>
  return {
    increment(name: EventName) { counters[name] = Math.min(counters[name] + 1, 9999) },
    snapshot() { return { ...counters } },
  }
}

export function installChatDiagnostics() {
  const counters = createCounters()
  const panel = document.createElement('details')
  panel.style.cssText = 'position:fixed;bottom:env(safe-area-inset-bottom, 0px);right:0;z-index:2147483647;background:#fff;color:#111;border:1px solid #777;border-radius:6px;font:14px sans-serif;max-width:90vw;max-height:60vh;overflow:auto'
  const summary = document.createElement('summary')
  summary.textContent = 'Chat diagnostics'
  summary.style.cssText = 'cursor:pointer;padding:6px'
  const button = document.createElement('button')
  button.textContent = 'Capture snapshot'
  button.style.cssText = 'padding:8px;margin:6px'
  const output = document.createElement('textarea')
  output.setAttribute('aria-label', 'Diagnostic snapshot, select and copy to share')
  output.readOnly = true
  output.rows = 10
  output.style.cssText = 'display:block;width: min(80vw, 360px);margin:6px;color:#111;background:#fff'
  panel.append(summary, button, output)
  document.body.append(panel)
  let lastExternalFocus: Element | null = document.activeElement
  document.addEventListener('focusin', event => {
    if (event.target instanceof Element && !panel.contains(event.target)) lastExternalFocus = event.target
  }, true)
  for (const name of eventNames) {
    const target = name === 'online' || name === 'offline' ? window : document
    target.addEventListener(name, () => counters.increment(name), { capture: true, passive: true })
  }
  button.addEventListener('click', () => {
    const chat = document.querySelector('[data-focus-zone="chat"]')
    const composer = document.querySelector('[data-tutorial="chat-input"]')
    const editable = composer?.matches('textarea, input, [contenteditable="true"]') ? composer : composer?.querySelector('textarea, input, [contenteditable="true"]')
    const state = (element: Element | null) => element ? {
      pointerEvents: getComputedStyle(element).pointerEvents,
      inert: !!element.closest('[inert]'),
    } : null
    output.value = JSON.stringify({
      version: 1,
      online: navigator.onLine,
      events: counters.snapshot(),
      body: state(document.body), root: state(document.getElementById('root')), chat: state(chat),
      modalCount: Math.min(document.querySelectorAll('dialog[open], [aria-modal="true"]').length, 9999),
      viewport: { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight), visualWidth: Math.round(window.visualViewport?.width ?? window.innerWidth), visualHeight: Math.round(window.visualViewport?.height ?? window.innerHeight) },
      composer: { present: !!editable, focusedBeforePanel: !!editable && (editable === lastExternalFocus || editable.contains(lastExternalFocus)), editable: !!editable && !editable.hasAttribute('disabled') && !editable.hasAttribute('readonly') && !editable.closest('[inert]') },
    }, null, 2)
    output.focus()
    output.select()
  })
}
