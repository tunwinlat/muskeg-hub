/**
 * pages:delete on a published page whose unpublish fails (#100). Only an
 * explicit `{ force: true }` deletes it; any other value (a missing options
 * object, "true", 1) keeps the page and its management token, so a later
 * refactor to a truthy check is caught here.
 *
 * Isolated: CRAFT_CONFIG_DIR and HOME must point at temp dirs before config
 * and credentials are first imported, and the test swaps globalThis.fetch.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'pages-delete-config-'))
const homeDir = mkdtempSync(join(tmpdir(), 'pages-delete-home-'))
process.env.HOME = homeDir
process.env.CRAFT_CONFIG_DIR = configDir

const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { registerPagesHandlers } = await import('../pages.ts')
const { createPage, setPageShareState, loadPageConfig, createCredentialPagePublishTokenStore } = await import('@craft-agent/shared/pages')
const { setSharingEnabled } = await import('@craft-agent/shared/sharing')

const WORKSPACE_ID = 'ws-pages-delete'
const realFetch = globalThis.fetch
let workspace: string
let deleteHandler: (...args: unknown[]) => Promise<{ publicCopyMayRemain: boolean }>

function publishedPage(name: string) {
  const page = createPage(workspace, { name, content: '<p>hi</p>' })
  setPageShareState(workspace, page.slug, {
    publicationId: 'pub-1', url: 'https://thecraftagents.com/p/pub-1', publishedRevision: 'r1',
    publishedContentDigest: 'a'.repeat(64), includesData: false, publishedAt: 1, updatedAt: 1, passwordProtected: false,
  })
  return page
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'pages-delete-ws-'))
  mkdirSync(workspace, { recursive: true })
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({ workspaces: [{ id: WORKSPACE_ID, name: 'Test', rootPath: workspace, createdAt: 1 }] }),
  )
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const server = {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, fn),
    push: () => {},
  }
  const deps = {
    platform: { logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } },
    sessionManager: { notifyConfigFileChange: () => {}, enqueuePageThumbnail: () => {} },
  }
  registerPagesHandlers(server as never, deps as never)
  deleteHandler = (...args) => handlers.get(RPC_CHANNELS.pages.DELETE)!({}, ...args) as Promise<{ publicCopyMayRemain: boolean }>
  // Unpublish fails: the service is unreachable.
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed')
  }) as unknown as typeof fetch
  setSharingEnabled('pages', true, 'thecraftagents.com')
})

afterEach(() => {
  globalThis.fetch = realFetch
  rmSync(workspace, { recursive: true, force: true })
})

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
})

async function expectKept(page: { id: string; slug: string }) {
  expect(existsSync(join(workspace, 'pages', page.slug))).toBe(true)
  expect(loadPageConfig(workspace, page.slug)?.share?.publicationId).toBe('pub-1')
  expect(await createCredentialPagePublishTokenStore().get(WORKSPACE_ID, page.id)).toBe('tok')
}

describe('pages:delete when unpublishing fails', () => {
  async function setup(name: string) {
    const page = publishedPage(name)
    await createCredentialPagePublishTokenStore().set(WORKSPACE_ID, page.id, 'tok', 'https://thecraftagents.com/p/api')
    return page
  }

  it('no options: page and token kept, rejected with PAGE_PUBLIC_COPY_STILL_ONLINE', async () => {
    const page = await setup('NoOptions')
    await expect(deleteHandler(WORKSPACE_ID, page.slug)).rejects.toThrow(/PAGE_PUBLIC_COPY_STILL_ONLINE/)
    await expectKept(page)
  })

  it('{ force: "true" } is not force: page kept', async () => {
    const page = await setup('StringTrue')
    await expect(deleteHandler(WORKSPACE_ID, page.slug, { force: 'true' })).rejects.toThrow(/PAGE_PUBLIC_COPY_STILL_ONLINE/)
    await expectKept(page)
  })

  it('{ force: 1 } is not force: page kept', async () => {
    const page = await setup('NumberOne')
    await expect(deleteHandler(WORKSPACE_ID, page.slug, { force: 1 })).rejects.toThrow(/PAGE_PUBLIC_COPY_STILL_ONLINE/)
    await expectKept(page)
  })

  it('{ force: true } deletes the page and reports the public copy may remain', async () => {
    const page = await setup('Forced')
    expect(await deleteHandler(WORKSPACE_ID, page.slug, { force: true })).toEqual({ publicCopyMayRemain: true })
    expect(existsSync(join(workspace, 'pages', page.slug))).toBe(false)
  })
})
