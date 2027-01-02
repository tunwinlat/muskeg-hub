import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { usePrivacyPolicy } from '../../usePrivacyPolicy'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
let release!: () => void
const pending = new Promise<void>(resolve => { release = resolve })
const calls: unknown[][] = []
let reads = 0
let offerVersionAvailable = false
const state = { status: 'connected', mode: 'local', nativeSetupAttachment: 'attachment', nativeSetupWorkspaceId: 'ws' }
const policy = { admissionAvailable: false, consentScope: 'attachment', policyVersion: 'v1', defaultPrivateMode: 'standard', strictAvailable: false, providers: [], windowsDirect: [
  { connectionSlug: 'codex-connection', provider: 'codex', model: 'exact-model', availability: 'limited', providerHistory: true, outsideWorkspace: true, canCreatePublic: true, canCreateStandard: false, acknowledged: false, acknowledgementToken: 'one-offer', policyVersion: 'direct-v2' },
] }
;(window as any).electronAPI = {
  onTransportConnectionStateChanged: () => () => {},
  getTransportConnectionState: async () => state,
  getWorkspacePrivacyPolicy: async () => { reads++; return { ...policy, windowsDirect: policy.windowsDirect.map(row => ({ ...row, policyVersion: offerVersionAvailable ? row.policyVersion : undefined })) } },
  acknowledgePrivateProvider: (...args: unknown[]) => { calls.push(args); return pending },
}
function View({ unlocked }: { unlocked: boolean }) {
  const { policy, acknowledgeDirect } = usePrivacyPolicy('ws', unlocked)
  return <><span>{policy?.windowsDirect?.[0]?.model ?? 'pending'}</span><button onClick={() => { if (policy?.windowsDirect?.[0]) void acknowledgeDirect(policy.windowsDirect[0]) }}>acknowledge</button></>
}
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
try {
  await act(async () => { root.render(<View unlocked />); await Promise.resolve(); await Promise.resolve() })
  await act(async () => { document.querySelector<HTMLButtonElement>('button')!.click(); await Promise.resolve() })
  check(Number(calls.length) === 0, 'missing version sent acknowledgment')
  offerVersionAvailable = true
  await act(async () => { root.render(<View unlocked={false} />); await Promise.resolve(); await Promise.resolve() })
  await act(async () => { root.render(<View unlocked />); await Promise.resolve(); await Promise.resolve() })
  await act(async () => { const button = Array.from(document.querySelectorAll('button')).find(item => item.textContent === 'acknowledge')!; button.click(); button.click(); await Promise.resolve(); await Promise.resolve() })
  check(calls.length === 1, 'duplicate or missing acknowledgment')
  check(JSON.stringify(calls[0]) === JSON.stringify(['attachment', 'ws', 'codex-connection', 'direct-v2', 'one-offer']), 'incorrect exact acknowledgment')
  await act(async () => { root.render(<View unlocked={false} />); await Promise.resolve(); await Promise.resolve() })
  const readsAfterLock = reads
  await act(async () => { release(); await Promise.resolve(); await Promise.resolve() })
  check(reads === readsAfterLock, 'retired acknowledgment refreshed a locked view')
  await act(async () => { Array.from(document.querySelectorAll('button')).find(item => item.textContent === 'acknowledge')!.click(); await Promise.resolve() })
  check(calls.length === 1, 'locked acknowledgment sent')
  result.textContent = 'WINDOWS_DIRECT_CONSENT_BROWSER_PASSED'
} catch (error) { result.textContent = `FAILED: ${String(error)}` }
