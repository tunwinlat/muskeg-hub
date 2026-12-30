import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as config from '@craft-agent/shared/config'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { PrivateUnlockStore } from '../../sessions/private-access'
import type { HandlerFn, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { registerWorkspaceCoreHandlers } from './workspace'

describe('workspace image authorization', () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64')
  let root: string
  let workspace: string
  let privateFolder: string
  let unlocks: PrivateUnlockStore
  let workspaceLookup: ReturnType<typeof spyOn<typeof config, 'getWorkspaceByNameOrId'>>

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-image-')))
    workspace = join(root, 'ws')
    privateFolder = join(workspace, 'sessions', 'private')
    mkdirSync(privateFolder, { recursive: true })
    unlocks = new PrivateUnlockStore()
    workspaceLookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({
      id: 'ws', name: 'ws', slug: 'ws', rootPath: workspace, createdAt: 0,
    })
    registerWorkspaceCoreHandlers(server, {
      privateUnlocks: unlocks,
      sessionManager: {
        async waitForSessionsLoaded() {},
        getSessions: () => [{ id: 'private', workspaceId: 'ws', isPrivate: true, sessionFolderPath: privateFolder }],
      },
    } as unknown as HandlerDeps)
  })

  afterEach(() => {
    workspaceLookup.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  const readImage = (path: unknown, clientId = 'locked') => handlers.get(RPC_CHANNELS.workspace.READ_IMAGE)!({
    clientId, workspaceId: 'ws', webContentsId: null,
  }, 'ws', path)

  it('preserves SVG, binary data URL and missing-file results', async () => {
    writeFileSync(join(workspace, 'icon..v2.svg'), svg)
    writeFileSync(join(workspace, '.svg'), svg)
    writeFileSync(join(workspace, 'icon.png'), png)
    expect(await readImage('./icon..v2.svg')).toBe(svg)
    expect(await readImage('.svg')).toBe(svg)
    expect(await readImage('icon.png')).toBe(`data:image/png;base64,${png.toString('base64')}`)
    expect(await readImage('missing.svg')).toBeNull()
    expect(await readImage('icon.png/nested.svg')).toBeNull()
    await expect(readImage('icon.txt')).rejects.toThrow('Invalid file type')
    await expect(readImage(join(workspace, 'icon.png'))).rejects.toThrow('Invalid workspace image path')
    await expect(readImage('../icon.svg')).rejects.toThrow('Invalid workspace image path')
    await expect(readImage(null)).rejects.toThrow('Invalid workspace image path')
  })

  it('accepts a link within the workspace and refuses a canonical target in a similarly named sibling', async () => {
    const sibling = join(root, 'ws-other')
    mkdirSync(sibling)
    writeFileSync(join(workspace, 'icon.svg'), svg)
    writeFileSync(join(sibling, 'icon.svg'), svg)
    symlinkSync(join(workspace, 'icon.svg'), join(workspace, 'local.svg'), 'file')
    symlinkSync(join(sibling, 'icon.svg'), join(workspace, 'sibling.svg'), 'file')
    expect(await readImage('local.svg')).toBe(svg)
    await expect(readImage('sibling.svg')).rejects.toThrow('outside workspace directory')
  })

  it('denies images inside the reserved auth directory', async () => {
    const auth = join(workspace, 'messaging', 'whatsapp-auth')
    mkdirSync(auth, { recursive: true })
    writeFileSync(join(auth, 'fixture.svg'), svg)
    await expect(readImage('messaging/whatsapp-auth/fixture.svg')).rejects.toThrow('cannot read sensitive files')
  })

  it('preserves connection-scoped Private checks for direct paths and links', async () => {
    const privateImage = join(privateFolder, 'icon.svg')
    writeFileSync(privateImage, svg)
    symlinkSync(privateImage, join(workspace, 'private.svg'), 'file')
    unlocks.unlock('unlocked', 'ws')
    for (const path of ['sessions/private/icon.svg', 'private.svg']) {
      await expect(readImage(path)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
      await expect(readImage(path, 'unlocked')).resolves.toBe(svg)
    }
    await expect(readImage('sessions/private/missing.svg')).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  })
})
