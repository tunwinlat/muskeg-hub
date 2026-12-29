import { describe, expect, it, mock } from 'bun:test'
import * as React from "react"
import { renderToStaticMarkup } from 'react-dom/server'
import type { SessionDelegation } from '@craft-agent/shared/teams/types'

mock.module('@/components/ui/button', () => ({ Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => React.createElement("button", props) }))
const { ManualContinuation, isManualContinuation } = await import('../ManualContinuation')

const base: SessionDelegation = { kind: 'team', status: 'running', title: 'Task', task: 'Task', startedAt: 1, updatedAt: 1 }

describe('manual continuation', () => {
  it('renders only during a running lead manual wait and opens once without sending', () => {
    let opens = 0
    const props = { delegation: base, hint: 'Send one message in this session to resume the lead.', openLabel: 'Open', onOpen: () => { opens++ } }
    expect(renderToStaticMarkup(React.createElement(ManualContinuation, props))).toBe('')
    const manual = { ...base, childReportWait: 'manual' as const }
    expect(isManualContinuation(manual)).toBe(true)
    const html = renderToStaticMarkup(React.createElement(ManualContinuation, { ...props, delegation: manual }))
    expect(html).toContain(props.hint)
    expect(html).toContain('>Open</button>')
    const element = ManualContinuation({ ...props, delegation: manual })!
    element.props.children[1].props.onClick()
    expect(opens).toBe(1)
    expect(renderToStaticMarkup(React.createElement(ManualContinuation, { ...props, delegation: { ...manual, childReportWait: undefined } }))).toBe('')
    expect(isManualContinuation({ ...manual, status: 'stopped' })).toBe(false)
    expect(isManualContinuation({ ...manual, kind: 'member' })).toBe(false)
  })
})
