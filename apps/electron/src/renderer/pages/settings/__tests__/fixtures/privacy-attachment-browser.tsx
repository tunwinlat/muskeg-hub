import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { usePrivacyPolicy } from '../../usePrivacyPolicy'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
let notify: (state: any) => void = () => {}
let resolveOld: (value: unknown) => void = () => {}
const old = new Promise(resolve => { resolveOld = resolve })
const calls: unknown[][] = []
let rejectFirst = true
let offer = 'offer'
const policy = { admissionAvailable: true, consentScope: 'attachment', policyVersion: 'v1', defaultPrivateMode: 'standard', strictAvailable: false,
  providers: [{ connectionSlug: 'example', name: 'Example', model: 'model-a', availability: 'limited', providerHistory: true, outsideWorkspace: true, acknowledged: false, acknowledgementToken: 'offer' }] }
const state = (attachment: string) => ({ status: 'connected', nativeSetupAttachment: attachment, nativeSetupWorkspaceId: 'ws' })
;(window as any).electronAPI = {
  onTransportConnectionStateChanged: (listener: typeof notify) => { notify = listener; return () => {} },
  getTransportConnectionState: async () => state('old'),
  getWorkspacePrivacyPolicy: (attachment: string) => attachment === 'old' ? old : Promise.resolve({ ...policy, providers: [{ ...policy.providers[0], acknowledgementToken: offer }] }),
  acknowledgePrivateProvider: async (...args: unknown[]) => { calls.push(args); if (rejectFirst) { rejectFirst = false; offer = 'fresh-offer'; throw new Error('expired') } },
}
function View() {
  const { policy, acknowledge } = usePrivacyPolicy('ws', true)
  return <><div id="status">{policy?.providers[0]?.name ?? 'pending'}</div><button onClick={() => void acknowledge('example')}>approve</button></>
}
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
try {
  await act(async () => { root.render(<View />); await Promise.resolve() })
  await act(async () => { notify(state('new')); await Promise.resolve(); await Promise.resolve() })
  check(document.getElementById('status')!.textContent === 'Example', 'new attachment status visible')
  await act(async () => { resolveOld({ ...policy, providers: [{ ...policy.providers[0], name: 'Retired' }] }); await Promise.resolve() })
  check(document.getElementById('status')!.textContent === 'Example', 'retired response discarded')
  await act(async () => document.querySelector('button')!.click())
  check(calls.length === 1 && calls[0]?.[0] === 'new' && calls[0]?.[1] === 'ws', 'consent bound to new attachment')
  check(calls.length === 1 && calls[0]?.[4] === 'offer', 'expired offer is not retried automatically')
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
  await act(async () => document.querySelector('button')!.click())
  check(Number(calls.length) === 2 && calls[1]?.[4] === 'fresh-offer', 'a new click uses a refreshed offer')
  await act(async () => { notify({ status: 'disconnected' }); document.querySelector('button')!.click() })
  check(Number(calls.length) === 2, 'disconnect immediately blocks consent')
  result.textContent = 'PRIVACY_ATTACHMENT_BROWSER_PASSED'
} catch (error) { result.textContent = `FAILED: ${String(error)}` }
