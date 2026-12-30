import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as config from '@craft-agent/shared/config'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '../../transport/types'
import { registerWorkspaceCoreHandlers } from './workspace'
import { registerServerHandlers } from './server'

const root = mkdtempSync(join(tmpdir(), 'public-workspace-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('workspace RPC public responses', () => {
  it('projects credentials on every workspace-returning channel', async () => {
    const ws = { id: 'local', name: 'Example', slug: 'example', rootPath: root, createdAt: 1, remoteServer: { url: 'wss://example.test/?key=synthetic-secret', token: 'synthetic-secret', remoteWorkspaceId: 'remote' } }
    const spies = [
      spyOn(config, 'getWorkspaces').mockReturnValue([ws]),
      spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue(ws),
      spyOn(config, 'addWorkspace').mockReturnValue(ws),
      spyOn(config, 'setActiveWorkspace').mockImplementation(() => {}),
    ]
    try {
      const handlers = new Map<string, HandlerFn>()
      const server = { handle: (channel: string, handler: HandlerFn) => handlers.set(channel, handler), updateClientWorkspace() {} } as unknown as RpcServer
      const messages: string[] = []
      const deps = { sessionManager: { getWorkspaces: () => [ws], getWorkspacesInfo: () => [ws], recoverPendingBranchFiles() {}, setupConfigWatcher() {} }, platform: { logger: { info: (s: string) => messages.push(s) } } } as never
      registerWorkspaceCoreHandlers(server, deps)
      registerServerHandlers(server, deps, {} as never)
      const context = { clientId: 'fixture' } as never
      const responses = [
        await handlers.get(RPC_CHANNELS.workspaces.GET)!(context),
        await handlers.get(RPC_CHANNELS.workspaces.CREATE)!(context, root, 'Example', ws.remoteServer),
        await handlers.get(RPC_CHANNELS.window.SWITCH_WORKSPACE)!(context, 'local'),
        await handlers.get(RPC_CHANNELS.server.GET_WORKSPACES)!(context),
        await handlers.get(RPC_CHANNELS.server.CREATE_WORKSPACE)!(context, 'Example'),
      ]
      for (const response of responses) {
        expect(JSON.stringify(response)).not.toContain('synthetic-secret')
        expect(JSON.stringify(response)).toContain('hasToken')
      }
      expect(JSON.stringify(messages)).not.toContain('synthetic-secret')
    } finally { for (const spy of spies) spy.mockRestore() }
  })
})
