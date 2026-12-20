import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PROTECTED_HARDLINK_DENIED, PROTECTED_READ_DENIED } from '@craft-agent/shared/agent/core/verified-read'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { registerSystemCoreHandlers } from '../system'

describe('shell path preflight', () => {
  let root: string
  let literalRoot: string
  let oldConfig: string | undefined
  let handlers: Map<string, (...args: any[]) => Promise<unknown>>
  let calls: string[]

  beforeEach(() => {
    oldConfig = process.env.CRAFT_CONFIG_DIR
    literalRoot = mkdtempSync(join(tmpdir(), 'shell-preflight-'))
    root = realpathSync.native(literalRoot)
    const config = join(root, 'config')
    mkdirSync(config)
    writeFileSync(join(config, 'config.json'), 'private fixture')
    writeFileSync(join(root, 'public.txt'), 'public fixture')
    const ordinaryDir = join(root, 'ordinary')
    mkdirSync(ordinaryDir)
    symlinkSync(ordinaryDir, join(root, 'ordinary-link'), 'junction')
    linkSync(join(config, 'config.json'), join(root, 'linked.txt'))
    symlinkSync(join(config, 'config.json'), join(root, 'symbolic.txt'), 'file')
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
      await expect(handler(ctx, join(root, 'linked.txt'))).rejects.toThrow(PROTECTED_HARDLINK_DENIED)
      await expect(handler(ctx, join(root, 'symbolic.txt'))).rejects.toThrow(PROTECTED_READ_DENIED)
      expect(calls).toEqual([])
      await handler(ctx, join(root, 'public.txt'))
      await handler(ctx, root)
      await handler(ctx, join(literalRoot, 'missing.txt'))
      await handler(ctx, join(root, 'ordinary-link', 'missing.txt'))
      expect(calls).toEqual([
        join(root, 'public.txt'), root, join(root, 'missing.txt'), join(root, 'ordinary', 'missing.txt'),
      ])
    })
  }
})
