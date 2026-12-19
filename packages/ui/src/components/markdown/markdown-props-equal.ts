import type { MarkdownProps } from './Markdown'

/**
 * Props comparison for MemoizedMarkdown: every prop that can change the output or the handlers
 * the rendered links call. `children` is the markdown source, so streaming text (a new string on
 * each flush) always re-renders; identical text with identical props skips the re-parse.
 *
 * The previous comparator ignored `className`, `collapsible`, `hideFirstMermaidExpand` and the
 * `onUrlClick` / `onFileClick` handlers, which would leave a stale handler or style behind.
 */
export function markdownPropsEqual(prev: MarkdownProps, next: MarkdownProps): boolean {
  return (
    prev.children === next.children &&
    prev.mode === next.mode &&
    prev.className === next.className &&
    prev.id === next.id &&
    prev.onUrlClick === next.onUrlClick &&
    prev.onFileClick === next.onFileClick &&
    prev.collapsible === next.collapsible &&
    prev.hideFirstMermaidExpand === next.hideFirstMermaidExpand &&
    prev.disablePreviewBlocks === next.disablePreviewBlocks
  )
}

