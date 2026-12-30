import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as config from '@craft-agent/shared/config'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '../../transport/types'
import { createLocalResourceTransferClient, registerResourcesHandlers } from './resources'
import { registerTransferHandlers } from './transfer'

const root = mkdtempSync(join(tmpdir(), 'resource-local-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe('local resource transfer client', () => {
  it('exports and imports through the real workspace handlers and refuses a different workspace ID', async () => {
    const source = join(root, 'source')
    const target = join(root, 'target')
    mkdirSync(join(source, 'skills', 'example'), { recursive: true })
    mkdirSync(target, { recursive: true })
    writeFileSync(join(source, 'skills', 'example', 'SKILL.md'), '# Synthetic skill')
    const workspaces = [{ id: 'other', name: 'source', rootPath: target }, { id: 'source', name: 'Source', rootPath: source }, { id: 'target', name: 'Target', rootPath: target }]
    const lookup = spyOn(config, 'getWorkspaces').mockReturnValue(workspaces as never)
    try {
      const deps = { sessionManager: { notifyConfigFileChange() {} }, platform: { logger: { info() {} } } } as never
      const from = createLocalResourceTransferClient(deps, 'source')
      const to = createLocalResourceTransferClient(deps, 'target')
      await expect(from.invoke(RPC_CHANNELS.resources.EXPORT, 'target', { skills: ['example'] })).rejects.toThrow('Invalid local resource operation')
      const exported = await from.invoke(RPC_CHANNELS.resources.EXPORT, 'source', { skills: ['example'] }) as { bundle: unknown }
      const result = await to.invoke(RPC_CHANNELS.resources.IMPORT, 'target', exported.bundle, 'skip') as { skills: { imported: string[] } }
      expect(result.skills.imported).toEqual(['example'])
      expect(readFileSync(join(target, 'skills', 'example', 'SKILL.md'), 'utf8')).toBe('# Synthetic skill')
    } finally { lookup.mockRestore() }
  })
  it('registers resource import for the authenticated chunk protocol', async () => {
    const target = join(root, 'chunk-target')
    mkdirSync(target, { recursive: true })
    const lookup = spyOn(config, 'getWorkspaceByNameOrId').mockReturnValue({ id: 'target', rootPath: target } as never)
    try {
      const handlers = new Map<string, HandlerFn>()
      const server = { handle: (channel: string, fn: HandlerFn) => { handlers.set(channel, fn) } } as unknown as RpcServer
      const deps = { sessionManager: { notifyConfigFileChange() {} }, platform: { logger: { info() {} } } } as never
      registerResourcesHandlers(server, deps)
      registerTransferHandlers(server)
      const content = Buffer.from('# Synthetic skill')
      const bundle = { version: 1, exportedAt: 1, resources: { skills: [{ slug: 'example', files: [{ relativePath: 'SKILL.md', contentBase64: content.toString('base64'), size: content.length }] }] } }
      const bytes = Buffer.from(JSON.stringify(bundle))
      const context = { clientId: 'fixture' } as never
      const start = await handlers.get(RPC_CHANNELS.transfer.START)!(context, { totalBytes: bytes.length, chunkCount: 1, channel: RPC_CHANNELS.resources.IMPORT, args: ['target', null, 'skip'], largeArgIndex: 1 }) as { transferId: string }
      await handlers.get(RPC_CHANNELS.transfer.CHUNK)!(context, { transferId: start.transferId, index: 0, data: bytes.toString('base64') })
      const result = await handlers.get(RPC_CHANNELS.transfer.COMMIT)!(context, { transferId: start.transferId }) as { skills: { imported: string[] } }
      expect(result.skills.imported).toEqual(['example'])
      expect(readFileSync(join(target, 'skills', 'example', 'SKILL.md'), 'utf8')).toBe('# Synthetic skill')
    } finally { lookup.mockRestore() }
  })
})
