import { describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
mock.module('@/components/ui/button', () => ({ Button: ({ children, variant, size, ...props }: any) => React.createElement('button', props, children) }))
const { SendButton } = await import('../SendButton')

async function render(processing: boolean, disabled = false, canSendNow = false) {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { translation: {
    'chat.stopResponse': 'Stop response', 'chat.queueNextTurn': 'Queue for next turn',
    'chat.queueNextTurnHint': 'After this turn', 'chat.sendNow': 'Send now', 'chat.sendNowHint': 'Queues if unavailable', 'shortcuts.sendMessage': 'Send message',
  } } }, keySeparator: false })
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n },
    React.createElement(SendButton, { isProcessing: processing, supportsQueue: true, canSendNow, disabled, onStop: () => {}, onSendBusy: () => {} })))
}

describe('composer send controls', () => {
  it('offers a normal submit while idle', async () => {
    const html = await render(false)
    expect(html).toContain('type="submit"')
    expect(html).not.toContain('Stop response')
  })
  it('offers separate stop and explicit queue while busy', async () => {
    const html = await render(true)
    expect(html).toContain('Stop response')
    expect(html).toContain('Queue for next turn')
    expect(html).toContain('After this turn')
    expect(html).not.toContain('type="submit"')
  })
  it('shows send now and its fallback hint when eligible', async () => {
    const html = await render(true, false, true)
    expect(html).toContain('Send now')
    expect(html).toContain('Queues if unavailable')
    expect(html).toContain('Queue for next turn')
  })
  it('disables sending without disabling stop', async () => {
    const html = await render(true, true)
    const buttons = html.match(/<button[^>]*>/g) ?? []
    expect(buttons).toHaveLength(2)
    expect(buttons[0]).not.toContain('disabled')
    expect(buttons[1]).toContain('disabled')
  })
})
