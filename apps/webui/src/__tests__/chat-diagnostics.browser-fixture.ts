import { installChatDiagnostics } from '../chat-diagnostics'

// Runs inside a browser: assert the JSON produced by the real capture button.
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
  root.innerHTML = html
  button.click()
  const result = JSON.parse(output.value).composer
  if (result.present !== present || result.editable !== editable) failures.push(`${name}: ${JSON.stringify(result)}`)
}
fetch('/result', { method: 'POST', body: JSON.stringify({ failures, count: cases.length }) })
