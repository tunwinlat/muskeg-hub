import { describe, expect, mock, test } from 'bun:test'
import React from "react"
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../../packages/shared/src/i18n/locales/en.json'

mock.module('./primitives', () => ({ StepFormLayout: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) }))
const { ProviderSelectStep } = await import('./ProviderSelectStep')

async function render(availability?: 'pending' | 'available' | 'legacy' | 'unavailable-windows' | 'unavailable-macos' | 'unknown') {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en } } })
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n }, React.createElement(ProviderSelectStep, { onSelect: () => {}, nativeCodexAvailability: availability })))
}

describe('native Codex provider choice', () => {
  test('does not assume availability when the capability is omitted', async () => {
    const buttons = (await render()).match(/<button\b[\s\S]*?<\/button>/g)!
    expect(buttons.map(button => /<button[^>]* disabled=/.test(button))).toEqual([false, false, true, false, false, false])
  })
  test('pending, failed, and Windows states disable only the native choice', async () => {
    for (const state of ['pending', 'unknown', 'unavailable-windows', 'unavailable-macos'] as const) {
      const html = await render(state)
      const buttons = html.match(/<button\b[\s\S]*?<\/button>/g)!
      expect(buttons).toHaveLength(6)
      expect(buttons.map(button => /<button[^>]* disabled=/.test(button))).toEqual([false, false, true, false, false, false])
      expect(html.includes('Native Codex execution is unavailable on Windows hosts.')).toBe(state === 'unavailable-windows')
      if (state === 'unknown') expect(buttons[2]).toContain('could not be confirmed')
      if (state === 'unavailable-macos') expect(buttons[2]).toContain('unavailable on macOS')
    }
  })
  test('available host retains the existing choice', async () => {
    const html = await render('available')
    expect(html).not.toContain('disabled=""')
    expect(html).toContain('ChatGPT Codex (native)')
  })
  test('legacy host retains a reachable choice with an unconfirmed support explanation', async () => {
    const html = await render('legacy')
    const buttons = html.match(/<button\b[\s\S]*?<\/button>/g)!
    expect(buttons[2]).not.toContain('disabled=""')
    expect(buttons[2]).toContain('does not report Codex support')
  })
})
