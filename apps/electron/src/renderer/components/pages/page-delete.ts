/**
 * Deleting a page from the UI (#100).
 *
 * A published page is unpublished first. When that fails (network, service
 * error, unknown publication host) the server keeps the page and its
 * management key and rejects with PAGE_PUBLIC_COPY_STILL_ONLINE. The UI then
 * asks "The public copy may stay online. Delete anyway?" with Cancel as the
 * default; only a confirmed retry passes `force`.
 */

export const PAGE_PUBLIC_COPY_STILL_ONLINE = 'PAGE_PUBLIC_COPY_STILL_ONLINE'

/** True for the server's "kept the page, public copy still online" refusal (the transport may wrap the message). */
export function isPublicCopyStillOnlineError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.includes(PAGE_PUBLIC_COPY_STILL_ONLINE)
}

export type PageDeleteOutcome =
  /** The page is gone; `publicCopyMayRemain` when its public copy could not be confirmed removed */
  | { status: 'deleted'; publicCopyMayRemain: boolean }
  /** Unpublishing failed and nothing was deleted: ask the user before forcing */
  | { status: 'needs-confirmation' }

export type DeletePageFn = (
  workspaceId: string,
  pageSlug: string,
  options?: { force?: boolean },
) => Promise<{ publicCopyMayRemain: boolean } | undefined>

/**
 * Delete a page. Without `force` a failed unpublish yields `needs-confirmation`
 * (page kept); with `force` the page is deleted regardless. Any other failure
 * is thrown.
 */
export async function runPageDelete(
  deletePage: DeletePageFn,
  workspaceId: string,
  pageSlug: string,
  options?: { force?: boolean },
): Promise<PageDeleteOutcome> {
  try {
    const result = await (options?.force ? deletePage(workspaceId, pageSlug, { force: true }) : deletePage(workspaceId, pageSlug))
    return { status: 'deleted', publicCopyMayRemain: Boolean(result?.publicCopyMayRemain) }
  } catch (error) {
    if (!options?.force && isPublicCopyStillOnlineError(error)) return { status: 'needs-confirmation' }
    throw error
  }
}
