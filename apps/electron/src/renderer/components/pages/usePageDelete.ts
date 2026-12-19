import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { runPageDelete } from './page-delete'

export interface PendingPageDelete {
  slug: string
  name: string
  /** The page is published: the first confirmation mentions its public copy */
  shared: boolean
  /** Unpublishing failed: the page was kept; asking whether to delete it anyway */
  publicCopyOnline: boolean
}

/**
 * Two-step delete of a page: confirm, then (only when a published page's
 * public copy cannot be removed) confirm again, with Cancel as the default.
 * `start` opens the first confirmation, `confirm` runs the current step.
 */
export function usePageDelete(workspaceId: string | null | undefined, onDeleted?: () => void) {
  const { t } = useTranslation()
  const [pending, setPending] = React.useState<PendingPageDelete | null>(null)
  const busy = React.useRef(false)

  const start = React.useCallback((page: { slug: string; name: string; shared: boolean }) => {
    setPending({ ...page, publicCopyOnline: false })
  }, [])
  const cancel = React.useCallback(() => setPending(null), [])

  const confirm = React.useCallback(async () => {
    if (!workspaceId || !pending || busy.current) return
    busy.current = true
    const { slug, name, shared, publicCopyOnline } = pending
    setPending(null)
    try {
      const outcome = await runPageDelete((ws, slug, options) => window.electronAPI.deletePage(ws, slug, options), workspaceId, slug, { force: publicCopyOnline })
      if (outcome.status === 'needs-confirmation') {
        // Nothing was deleted: keep the page and ask.
        setPending({ slug, name, shared, publicCopyOnline: true })
        return
      }
      if (outcome.publicCopyMayRemain) {
        toast.warning(t('toast.pageDeleted', { name }), { description: t('toast.pagePublicCopyMayRemain') })
      } else {
        toast.success(t('toast.pageDeleted', { name }))
      }
      onDeleted?.()
    } catch (err) {
      toast.error(t('toast.pageDeleteFailed'), { description: err instanceof Error ? err.message : String(err) })
    } finally {
      busy.current = false
    }
  }, [workspaceId, pending, t, onDeleted])

  return { pending, start, cancel, confirm }
}
