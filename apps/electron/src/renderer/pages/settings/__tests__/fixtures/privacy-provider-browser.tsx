import { act } from 'react'
import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { ProviderRow } from '../../PrivacyProviderRow'
import { PrivateModeChoices } from '@/components/private/PrivateModeChoices'

await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false, interpolation: { escapeValue: false } })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
const provider = { connectionSlug: 'example', name: 'Example', model: 'model-a', availability: 'limited', providerHistory: true, outsideWorkspace: true, acknowledged: false, acknowledgementToken: 'offer' } as const
let approvals = 0
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
try {
  await act(async () => root.render(<ProviderRow provider={provider} busy={false} admissionAvailable={false} acknowledge={() => approvals++} />))
  check(!Array.from(document.querySelectorAll('button')).some(x => x.textContent?.includes('I understand and allow')), 'unavailable admission does not offer acknowledgment')
  await act(async () => root.render(<ProviderRow provider={provider} busy={false} admissionAvailable acknowledge={() => approvals++} />))
  const button = document.querySelector<HTMLButtonElement>('button[aria-label="Privacy warning for Example"]')!
  const tooltip = document.querySelector<HTMLElement>('[role=tooltip]')!
  check(button && tooltip, 'warning and tooltip exist')
  await act(async () => button.focus())
  check(button.getAttribute('aria-expanded') === 'true' && getComputedStyle(tooltip).display !== 'none', 'keyboard focus reveals warning')
  check(tooltip.textContent?.includes('history or logs') && tooltip.textContent.includes('outside the workspace'), 'warning describes both risks')
  await act(async () => { button.blur(); button.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })) })
  check(button.getAttribute('aria-expanded') === 'true', 'hover reveals warning')
  await act(async () => button.parentElement!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })))
  await act(async () => button.click())
  check(button.getAttribute('aria-expanded') === 'true', 'tap opens warning')
  check(approvals === 0, 'warning interactions do not consent')
  const approve = Array.from(document.querySelectorAll('button')).find(x => x.textContent?.includes('I understand and allow'))!
  check(approve && !approve.disabled, 'affirmative consent button present')
  await act(async () => approve.click())
  check(Number(approvals) === 1, 'affirmative action triggers exactly one callback')
  await act(async () => root.render(<ProviderRow provider={{ ...provider, availability: 'unsupported' }} busy={false} admissionAvailable acknowledge={() => approvals++} />))
  check(!document.querySelector('button'), 'unsupported provider offers no setup or acknowledgment')
  const modes = { admissionAvailable: false, defaultPrivateMode: 'standard', strictAvailable: false, policyVersion: 'v1', providers: [] } as const
  await act(async () => root.render(<PrivateModeChoices policy={{ ...modes, providers: [] }} onChoose={() => approvals++} />))
  check(!document.querySelector('button'), 'disabled admission offers no mode choices')
  await act(async () => root.render(<PrivateModeChoices policy={{ ...modes, providers: [], admissionAvailable: true }} onChoose={() => approvals++} />))
  const choices = Array.from(document.querySelectorAll('button'))
  check(choices.length === 3 && choices[2]?.disabled, 'enabled admission offers default and Standard but Strict remains disabled')
  await act(async () => choices[1]!.click())
  check(Number(approvals) === 2, 'explicit Standard requires a separate action')
  result.textContent = 'PRIVACY_PROVIDER_BROWSER_PASSED'
} catch (error) { result.textContent = `FAILED: ${String(error)}` }
