import { bindDiagnosticTransport, installChatDiagnostics } from '../chat-diagnostics'

// Runs inside a browser: assert the JSON produced by the real capture button.
bindDiagnosticTransport({ getConnectionState: () => ({ status: 'connecting' }), onConnectionStateChanged: () => () => {} })
installChatDiagnostics()
const root = document.createElement('div')
root.id = 'root'
document.body.prepend(root)
const panel = document.querySelector('details')!
panel.open = true
const button = panel.querySelector('button')!
const output = panel.querySelector('textarea')!
const cases: Array<[string, string, boolean, boolean]> = [
  ['enabled rich input', '<div data-tutorial="chat-input" contenteditable="true"></div>', true, true],
  ['disabled rich input', '<div data-tutorial="chat-input" contenteditable="false" aria-disabled="true"></div>', true, false],
  ['wrapped enabled', '<div data-tutorial="chat-input"><div contenteditable="true"></div></div>', true, true],
  ['wrapped disabled', '<div data-tutorial="chat-input"><div contenteditable="false"></div></div>', true, false],
  ['readonly textarea', '<textarea data-tutorial="chat-input" readonly></textarea>', true, false],
  ['disabled fieldset', '<fieldset disabled><input data-tutorial="chat-input"></fieldset>', true, false],
  ['inert ancestor', '<div inert><div data-tutorial="chat-input" contenteditable="true"></div></div>', true, false],
  ['aria readonly', '<div data-tutorial="chat-input" contenteditable="true" aria-readonly="true"></div>', true, false],
  ['absent', '', false, false],
]
const failures: string[] = []
for (const [name, html, present, editable] of cases) {
  root.innerHTML = `<div data-focus-zone="chat">${html}</div>`
  button.click()
  const result = JSON.parse(output.value).composer
  if (result.present !== present || result.editable !== editable) failures.push(`${name}: ${JSON.stringify(result)}`)
}
async function injectedState() {
  let transition: (state: { status: unknown }) => void = () => {}
  bindDiagnosticTransport({ getConnectionState: () => ({ status: 'connected' }), onConnectionStateChanged: cb => { transition = cb; return () => {} } })
  const secret = 'PRIVATE_SEEDED_MESSAGE_7462'
  root.innerHTML = `<div data-focus-zone="chat"><textarea data-tutorial="chat-input" aria-label="${secret}">${secret}</textarea><div data-radix-scroll-area-viewport style="height:20px;overflow:hidden"><div style="height:100px">${secret}</div></div></div><div role="menu" aria-modal="true">${secret}</div>`
  const composer = root.querySelector('textarea')!
  composer.focus()
  document.body.style.pointerEvents = 'none'
  document.body.style.overflow = 'hidden'
  root.inert = true
  transition({ status: 'reconnecting' })
  await new Promise(resolve => setTimeout(resolve, 30))
  root.inert = false
  root.querySelector('[role="menu"]')!.remove()
  document.body.style.pointerEvents = ''
  document.body.style.overflow = ''
  transition({ status: 'connected' })
  await new Promise(resolve => setTimeout(resolve, 30))
  button.click()
  const text = output.value
  const snapshot = JSON.parse(text)
  const history = snapshot.history as Array<Record<string, any>>
  if (!history.some(state => state.transportStatus === 'connecting')) failures.push('initial transport bind was lost')
  if (snapshot.version !== 2 || history.length > 32) failures.push('history schema or bound')
  if (!history.some(state => state.transportStatus === 'reconnecting' && state.menu && state.modal && state.bodyPointerLocked && state.bodyScroll.overflowY === 'locked' && state.rootInert)) failures.push('missing injected locked overlay state')
  if (!history.some(state => state.focus === 'composer')) failures.push('missing composer focus')
  if (!history.some(state => state.chatScroll?.overflowY === 'locked' && state.chatScroll.rangeY)) failures.push('missing chat scroll state')
  if (!history.some(state => state.transportStatus === 'connected' && !state.menu && !state.bodyPointerLocked && !state.rootInert)) failures.push('missing recovered state')
  if (text.includes(secret)) failures.push('private fixture string leaked')
  for (let i = 0; i < 40; i++) transition({ status: i % 2 ? 'connected' : 'reconnecting' })
  button.click()
  if (JSON.parse(output.value).history.length !== 32 || output.value.includes(secret)) failures.push('history eviction or privacy failure')
  const another = document.createElement('div')
  another.setAttribute('data-focus-zone', 'chat')
  root.append(another)
  await new Promise(resolve => setTimeout(resolve, 150))
  button.click()
  const ambiguous = JSON.parse(output.value)
  if (ambiguous.composer.present || ambiguous.history.at(-1).chatScroll !== null) failures.push('ambiguous panes exposed specifics')
  panel.querySelectorAll('button')[1]!.click()
  if (output.value || !button.disabled) failures.push('stop did not clear and disable capture')
  let resubscribed = false
  bindDiagnosticTransport({ getConnectionState: () => ({ status: secret }), onConnectionStateChanged: () => { resubscribed = true; return () => {} } })
  if (resubscribed) failures.push('transport resubscribed after stop')
  transition({ status: secret })
  button.click()
  if (output.value.includes(secret) || output.value) failures.push('capture after clear retained data')
  fetch('/result', { method: 'POST', body: JSON.stringify({ failures, count: cases.length + 1 }) })
}
void injectedState()
