import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { WindowsDirectTrustSettings } from '../../../../components/settings/WindowsDirectTrustSettings'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
let finishOld: (value: unknown) => void = () => {}
const pending = new Promise(resolve => { finishOld = resolve })
const calls: string[] = []
;(window as any).electronAPI = {
  windowsDirectTrust: (attachment: string, action: string) => {
    calls.push(`${attachment}:${action}`)
    return action === 'list' ? Promise.resolve([]) : pending
  },
}
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
try {
  await act(async () => { root.render(<WindowsDirectTrustSettings attachment="old" openAccount={() => {}} />); await Promise.resolve() })
  const select = document.querySelector('button')!
  await act(async () => { select.click(); select.click() })
  check(calls.filter(call => call === 'old:select').length === 1, 'duplicate selection submitted')
  await act(async () => { root.render(<WindowsDirectTrustSettings attachment="new" openAccount={() => {}} />); await Promise.resolve() })
  await act(async () => { finishOld([{ provider: 'codex', executable: 'retired-path' }]); await Promise.resolve() })
  check(!document.body.textContent?.includes('retired-path'), 'retired attachment result displayed')
  check(calls.includes('new:list'), 'new attachment not loaded')
  result.textContent = 'WINDOWS_DIRECT_TRUST_BROWSER_PASSED'
} catch (error) { result.textContent = `FAILED: ${String(error)}` }
