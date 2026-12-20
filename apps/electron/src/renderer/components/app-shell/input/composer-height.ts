import { getStructuredInputMaxHeight } from './structured-height'

/** The freeform budget includes its action row, not just the editable text. */
export function getComposerMaxHeight(availableHeight: number, mode: 'freeform' | 'structured' | 'project-freeform'): number {
  if (mode === 'project-freeform') {
    if (!Number.isFinite(availableHeight)) return 176
    const available = Math.max(0, availableHeight)
    return Math.min(176, available, Math.max(96, Math.floor(available / 3)))
  }
  if (!Number.isFinite(availableHeight)) return mode === 'freeform' ? 584 : 480
  const available = Math.max(0, availableHeight)
  return mode === 'freeform'
    ? Math.min(584, Math.floor(available * 0.66))
    : Math.min(available, getStructuredInputMaxHeight(available))
}
