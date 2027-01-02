import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { WindowsDirectChatDialog } from '../../../../components/app-shell/WindowsDirectChatDialog'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
const calls: unknown[] = []
const rows = [
  { connectionSlug: 'saved', provider: 'muse' as const, model: 'exact-model', availability: 'limited' as const, providerHistory: true as const, outsideWorkspace: true as const, canCreatePublic: true, canCreateStandard: false },
  { connectionSlug: 'blocked', provider: 'codex' as const, model: 'other-model', availability: 'unsupported' as const, providerHistory: true as const, outsideWorkspace: true as const, canCreatePublic: false, canCreateStandard: false },
]
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
try {
  await act(async () => { root.render(<WindowsDirectChatDialog rows={rows} busy={false} close={() => {}} create={row => calls.push(row)} />); await Promise.resolve() })
  const select = document.querySelector('select')!
  const buttons = Array.from(document.querySelectorAll('button'))
  const create = buttons.find(button => button.textContent === 'windowsDirectChat.create')!
  check(create.disabled, 'create enabled before selection')
  check(!!select.closest('label'), 'provider select has no label')
  select.focus()
  check(document.activeElement === select, 'provider select cannot receive focus')
  const details = document.querySelector('details')!
  check(!!details.querySelector('summary')?.getAttribute('title'), 'disclosure hover warning absent')
  await act(async () => { details.querySelector('summary')!.click() })
  check(details.open, 'disclosure does not open')
  check(select.options[2]?.disabled, 'unsupported provider enabled')
  check(document.body.textContent?.includes('windowsDirectChat.warning'), 'warning absent')
  await act(async () => { select.value = select.options[1]!.value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  check(!create.disabled, 'qualified provider not selectable')
  await act(async () => { create.click() })
  check(calls.length === 1 && calls[0] === rows[0], 'selection changed the exact model or provider')
  await act(async () => { root.render(<WindowsDirectChatDialog rows={rows} mode="standard" busy={false} close={() => {}} create={row => calls.push(row)} />) })
  check(create.disabled && select.options[1]?.disabled, 'unacknowledged Standard provider enabled')
  check(document.body.textContent?.includes('windowsDirectChat.standardDisclosure'), 'Standard disclosure absent')
  const approved = [{ ...rows[0]!, acknowledged: true, canCreateStandard: true, consentReceiptId: 'muse-receipt' }, { ...rows[1]!, availability: 'limited' as const, acknowledged: true, canCreateStandard: true, consentReceiptId: 'codex-receipt' }, { ...rows[0]!, provider: 'antigravity' as const, connectionSlug: 'vendor', acknowledged: true, canCreateStandard: true, consentReceiptId: 'vendor-receipt' }]
  await act(async () => { root.render(<WindowsDirectChatDialog rows={approved} mode="standard" busy={false} close={() => {}} create={row => calls.push(row)} />) })
  check(create.disabled && !select.options[1]?.disabled && !select.options[2]?.disabled && !select.options[3]?.disabled, 'Standard requires an explicit current selection')
  await act(async () => { select.value = select.options[2]!.value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => { create.click() })
  check(calls.at(-1) === approved[1], 'Standard selection did not retain exact approved provider')
  await act(async () => { select.value = select.options[3]!.value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => { create.click() })
  check(calls.at(-1) === approved[2], 'Antigravity offer not selected')
  await act(async () => { select.value = select.options[2]!.value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => { root.render(<WindowsDirectChatDialog rows={[approved[0]!, { ...approved[1]!, consentReceiptId: 'reapproved' }]} mode="standard" busy={false} close={() => {}} create={row => calls.push(row)} />) })
  check(create.disabled && select.value === '', 'same-tuple reapproval silently replaced the selected offer')
  await act(async () => { root.render(<WindowsDirectChatDialog rows={rows} busy close={() => {}} create={row => calls.push(row)} />) })
  check(create.disabled && select.disabled, 'pending controls remain enabled')
  result.textContent = 'WINDOWS_DIRECT_CHAT_BROWSER_PASSED'
} catch (error) { result.textContent = `FAILED: ${String(error)}` }
