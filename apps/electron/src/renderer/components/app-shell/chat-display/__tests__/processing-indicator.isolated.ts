import { describe, expect, mock, test } from 'bun:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
mock.module('@craft-agent/ui', () => ({ Spinner: () => React.createElement('span') }))
mock.module('@craft-agent/ui/motion', () => ({ TWEEN: { fast: {} } }))
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, values?: { count?: number }) => `${key}${values?.count ?? ''}` }) }))
const { ProcessingIndicator } = await import('../ProcessingIndicator')
const { deriveLiveProgress, progressScope } = await import('../live-progress')
const { markLiveTool } = await import('../../../../event-processor/live-tool-marker')

describe('processing indicator', () => {
  test('keeps status and timer separate and permits the status to wrap on narrow screens', () => {
    const html = renderToStaticMarkup(React.createElement(ProcessingIndicator, { statusMessage: 'Compacting', progress: { kind: 'tool', completed: 3, toolCategory: 'reading' } }))
    expect(html).toContain('role="status"')
    expect(html).toMatch(/role="status"[\s\S]*<\/span><\/span><span role="timer"/)
    expect(html).toContain('break-words')
    expect(html).toContain('Compacting')
    expect(html).not.toContain('Read')
    expect(html).toContain('shrink-0 text-label-sm')
  })
  test('renders a localized category and actual finished count', () => {
    const html = renderToStaticMarkup(React.createElement(ProcessingIndicator, { progress: { kind: 'tool', completed: 3, toolCategory: 'reading' } }))
    expect(html).toContain('chat.liveProgress.reading')
    expect(html).not.toContain('Read')
    expect(html).toContain('chat.liveProgress.completed3')
    expect(html).toMatch(/role="status"[\s\S]*<\/span><\/span><span role="timer"/)
  })
  test('unknown tool text never reaches the rendered generic state', () => {
    const progress = deriveLiveProgress(progressScope([
      { id: 'u', role: 'user', timestamp: 1, content: '' },
      markLiveTool({ id: 't', role: 'tool', timestamp: 2, content: 'private result', toolName: 'private name', toolInput: { secret: 'private input' }, toolIntent: 'private intent', toolStatus: 'executing' }),
    ]), true)
    const html = renderToStaticMarkup(React.createElement(ProcessingIndicator, { progress }))
    expect(html).toContain('chat.liveProgress.tool')
    expect(html).not.toContain('private')
  })
})
