import { describe, expect, mock, test } from 'bun:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
mock.module('@craft-agent/ui', () => ({ Spinner: () => React.createElement('span') }))
mock.module('@craft-agent/ui/motion', () => ({ TWEEN: { fast: {} } }))
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { count?: number }) => `${key}${values?.count ?? ''}` }) }))
const { ProcessingIndicator } = await import('../ProcessingIndicator')

describe('processing indicator', () => {
  test('keeps status and timer separate and permits the status to wrap on narrow screens', () => {
    const html = renderToStaticMarkup(React.createElement(ProcessingIndicator, { statusMessage: 'Compacting', progress: { kind: 'tool', completed: 3, toolLabel: 'Read' } }))
    expect(html).toContain('role="status"')
    expect(html).toMatch(/role="status"[\s\S]*<\/span><\/span><span role="timer"/)
    expect(html).toContain('break-words')
    expect(html).toContain('Compacting')
    expect(html).not.toContain('Read')
    expect(html).toContain('shrink-0 text-label-sm')
  })
  test('renders an allowed tool label and actual finished count', () => {
    const html = renderToStaticMarkup(React.createElement(ProcessingIndicator, { progress: { kind: 'tool', completed: 3, toolLabel: 'Read' } }))
    expect(html).toContain('chat.liveProgress.tool')
    expect(html).toContain('Read')
    expect(html).toContain('chat.liveProgress.completed3')
    expect(html).toMatch(/role="status"[\s\S]*<\/span><\/span><span role="timer"/)
  })
})
