import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { registerSystemCoreHandlers } from '../system'

describe('shell path preflight', () => {
  let root: string
  let oldConfig: string | undefined
  let handlers: Map<string, (...args: any[]) => Promise<unknown>>
  let calls: string[]

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'shell-preflight-')))
    const config = join(root, 'config')
    mkdirSync(config)
    writeFileSync(join(config, 'config.json'), 'private fixture')
    writeFileSync(join(root, 'public.txt'), 'public fixture')
    linkSync(join(config, 'config.json'), join(root, 'linked.txt'))
    symlinkSync(join(config, 'config.json'), join(root, 'symbolic.txt'), 'file')
    oldConfig = process.env.CRAFT_CONFIG_DIR
    process.env.CRAFT_CONFIG_DIR = config
    handlers = new Map()
    calls = []
    const server = {
      handle: (channel: string, fn: (...args: any[]) => Promise<unknown>) => handlers.set(channel, fn),
      invokeClient: async (_client: string, _capability: string, path: string) => { calls.push(path); return {} },
    }
    const deps = {
      windowManager: {},
      platform: { logger: { error: () => {} } },
      sessionManager: { waitForSessionsLoaded: async () => {}, getSessions: () => [] },
    }
    registerSystemCoreHandlers(server as never, deps as never)
  })
  afterEach(() => {
    if (oldConfig === undefined) delete process.env.CRAFT_CONFIG_DIR
    else process.env.CRAFT_CONFIG_DIR = oldConfig
    rmSync(root, { recursive: true, force: true })
  })
  for (const channel of [RPC_CHANNELS.shell.OPEN_FILE, RPC_CHANNELS.shell.SHOW_IN_FOLDER]) {
    test(`${channel} rejects protected aliases and permits ordinary files and directories`, async () => {
      const handler = handlers.get(channel)!
      const ctx = { workspaceId: null, clientId: 'test' }
      for (const name of ['linked.txt', 'symbolic.txt']) {
        await expect(handler(ctx, join(root, name))).rejects.toThrow('Access denied')
      }
      expect(calls).toEqual([])
      await handler(ctx, join(root, 'public.txt'))
      await handler(ctx, root)
      await handler(ctx, join(root, 'missing.txt'))
      expect(calls).toEqual([join(root, 'public.txt'), root, join(root, 'missing.txt')])
    })
  }
})
