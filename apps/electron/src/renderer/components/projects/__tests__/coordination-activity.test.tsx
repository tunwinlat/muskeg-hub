import { beforeAll, describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { I18nextProvider } from 'react-i18next'
import { setupI18n } from '@craft-agent/shared/i18n'
mock.module('@/components/ui/button', () => ({
  Button: ({ children, variant: _variant, ...props }: React.ComponentProps<'button'> & { variant?: string }) => <button {...props}>{children}</button>,
}))
let CoordinationActivity: typeof import('../CoordinationActivity').CoordinationActivity
beforeAll(async () => { ({ CoordinationActivity } = await import('../CoordinationActivity')) })
const i18n = setupI18n()

function render(element: React.ReactElement) {
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)
}

describe('CoordinationActivity', () => {
  it('renders the supplied recipient-scoped activity and manual escalation', () => {
    const html = render(<CoordinationActivity stoppingId="run-1" onStop={() => {}} items={[{
      id: 'run-1', title: 'Plan integration', status: 'Waiting', recipients: ['Private service'],
      budget: '2 messages remaining', deadline: 'Tomorrow', busyReason: 'Recipient busy',
      manualEscalation: 'A local implementation is required.', canStop: true,
    }]} />)
    for (const text of ['Private service', '2 messages remaining', 'Tomorrow', 'Recipient busy', 'A user turn may be needed', 'Stopping…']) expect(html).toContain(text)
    expect(html).toContain('disabled')
    expect(html).not.toContain('Third client')
  })

  it('shows an empty state without a stop action', () => {
    const html = render(<CoordinationActivity items={[]} stoppingId={null} onStop={() => {}} />)
    expect(html).toContain('No coordination activity')
    expect(html).not.toContain('<button')
  })
})
