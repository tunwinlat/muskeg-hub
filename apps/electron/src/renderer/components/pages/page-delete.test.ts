import { describe, expect, it } from 'bun:test'
import { isPublicCopyStillOnlineError, runPageDelete, type DeletePageFn } from './page-delete'

const STILL_ONLINE = 'PAGE_PUBLIC_COPY_STILL_ONLINE: The page "q3" is published and its public copy could not be removed (network down).'

/** A server stand-in: records calls; a non-forced delete is refused while unpublishing fails. */
function fakeServer(options: { unpublishFails: boolean; otherError?: string }) {
  const calls: Array<{ slug: string; force: boolean }> = []
  let exists = true
  const deletePage: DeletePageFn = async (_ws, slug, opts) => {
    const force = opts?.force === true
    calls.push({ slug, force })
    if (options.otherError) throw new Error(options.otherError)
    if (options.unpublishFails && !force) throw new Error(STILL_ONLINE)
    exists = false
    return { publicCopyMayRemain: options.unpublishFails }
  }
  return { calls, deletePage, pageExists: () => exists }
}

describe('isPublicCopyStillOnlineError', () => {
  it('matches the server refusal, also when the transport wraps the message', () => {
    expect(isPublicCopyStillOnlineError(new Error(STILL_ONLINE))).toBe(true)
    expect(isPublicCopyStillOnlineError(new Error(`Error invoking remote method 'pages:delete': Error: ${STILL_ONLINE}`))).toBe(true)
  })
  it('ignores other errors', () => {
    expect(isPublicCopyStillOnlineError(new Error('Workspace not found'))).toBe(false)
    expect(isPublicCopyStillOnlineError(undefined)).toBe(false)
  })
})

describe('runPageDelete (#100)', () => {
  it('unpublish ok → the page is deleted without asking', async () => {
    const server = fakeServer({ unpublishFails: false })
    expect(await runPageDelete(server.deletePage, 'ws', 'q3')).toEqual({ status: 'deleted', publicCopyMayRemain: false })
    expect(server.pageExists()).toBe(false)
    expect(server.calls).toEqual([{ slug: 'q3', force: false }])
  })

  it('unpublish fails → asks for confirmation and keeps the page', async () => {
    const server = fakeServer({ unpublishFails: true })
    expect(await runPageDelete(server.deletePage, 'ws', 'q3')).toEqual({ status: 'needs-confirmation' })
    expect(server.pageExists()).toBe(true)
  })

  it('cancel → nothing more is sent, the page stays', async () => {
    const server = fakeServer({ unpublishFails: true })
    await runPageDelete(server.deletePage, 'ws', 'q3')
    // The user cancelled the confirmation: the UI makes no further call.
    expect(server.calls).toHaveLength(1)
    expect(server.pageExists()).toBe(true)
  })

  it('confirm → deletes anyway and reports that the public copy may remain', async () => {
    const server = fakeServer({ unpublishFails: true })
    await runPageDelete(server.deletePage, 'ws', 'q3')
    expect(await runPageDelete(server.deletePage, 'ws', 'q3', { force: true })).toEqual({ status: 'deleted', publicCopyMayRemain: true })
    expect(server.pageExists()).toBe(false)
    expect(server.calls).toEqual([{ slug: 'q3', force: false }, { slug: 'q3', force: true }])
  })

  it('other failures are thrown, not turned into a confirmation', async () => {
    const server = fakeServer({ unpublishFails: false, otherError: 'Workspace not found: ws' })
    await expect(runPageDelete(server.deletePage, 'ws', 'q3')).rejects.toThrow('Workspace not found')
    await expect(runPageDelete(server.deletePage, 'ws', 'q3', { force: true })).rejects.toThrow('Workspace not found')
  })

  it('a forced delete never asks again, even for the still-online error', async () => {
    const deletePage: DeletePageFn = async () => { throw new Error(STILL_ONLINE) }
    await expect(runPageDelete(deletePage, 'ws', 'q3', { force: true })).rejects.toThrow('PAGE_PUBLIC_COPY_STILL_ONLINE')
  })
})
