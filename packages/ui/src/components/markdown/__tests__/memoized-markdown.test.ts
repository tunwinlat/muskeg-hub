import { describe, it, expect } from 'bun:test'
import { markdownPropsEqual } from '../markdown-props-equal'
import type { MarkdownProps } from '../Markdown'

const base: MarkdownProps = { children: '# hi', mode: 'minimal', hideFirstMermaidExpand: false }

describe('markdownPropsEqual (MemoizedMarkdown comparator)', () => {
  it('skips re-render for identical text and props', () => {
    expect(markdownPropsEqual(base, { ...base })).toBe(true)
  })

  it('re-renders when the streamed text grows', () => {
    expect(markdownPropsEqual(base, { ...base, children: '# hi there' })).toBe(false)
  })

  it('re-renders when the mode, className, collapsible or mermaid flag changes', () => {
    expect(markdownPropsEqual(base, { ...base, mode: 'full' })).toBe(false)
    expect(markdownPropsEqual(base, { ...base, className: 'x' })).toBe(false)
    expect(markdownPropsEqual(base, { ...base, collapsible: true })).toBe(false)
    expect(markdownPropsEqual(base, { ...base, hideFirstMermaidExpand: true })).toBe(false)
  })

  it('re-renders when a link handler changes (no stale handlers)', () => {
    const a = () => {}
    const b = () => {}
    expect(markdownPropsEqual({ ...base, onUrlClick: a }, { ...base, onUrlClick: a })).toBe(true)
    expect(markdownPropsEqual({ ...base, onUrlClick: a }, { ...base, onUrlClick: b })).toBe(false)
    expect(markdownPropsEqual({ ...base, onFileClick: a }, { ...base, onFileClick: b })).toBe(false)
  })

  it('re-renders when the id or the disabled preview blocks change', () => {
    expect(markdownPropsEqual({ ...base, id: 'a' }, { ...base, id: 'b' })).toBe(false)
    expect(markdownPropsEqual(
      { ...base, disablePreviewBlocks: new Set(['doc'] as never) },
      { ...base, disablePreviewBlocks: new Set(['doc'] as never) },
    )).toBe(false) // a new Set is a new identity: callers must hoist a constant
  })
})
