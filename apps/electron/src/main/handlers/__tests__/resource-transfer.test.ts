import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { transferResourceToWorkspace, type ResourceTransferDeps } from '../resource-transfer'
import type { RemoteWorkspaceLike } from '../remote-server-ops'

const bundle = { version: 1, resources: { skills: [] } }
const result = { sources: { imported: [], skipped: [], failed: [], warnings: [] }, skills: { imported: ['safe'], skipped: [], failed: [], warnings: [] }, automations: { imported: [], skipped: [], failed: [], warnings: [] } }
const event = { sender: { id: 1 } } as never

function setup() {
  const workspaces: RemoteWorkspaceLike[] = [
    { id: 'source', rootPath: '/source' },
    { id: 'target', rootPath: '/target', remoteServer: { url: 'wss://example.test', token: 'synthetic-secret', remoteWorkspaceId: 'remote' } },
  ]
  const calls: Array<{ channel: string; args: unknown[] }> = []
  const connections: string[] = []
  let confirm = true
  let sourceId = 'source'
  let onConfirm = () => {}
  const client = {
    invoke: async (channel: string, ...args: unknown[]) => {
      calls.push({ channel, args })
      return channel === RPC_CHANNELS.resources.EXPORT ? { bundle, warnings: ['warning'] } : result
    },
    destroy() {},
  }
  const deps: ResourceTransferDeps = {
    getWorkspaces: () => workspaces,
    getSourceWorkspaceId: () => sourceId,
    connectLocal: async (id) => { connections.push(`local:${id}`); return { client, error: null } },
    connectRemote: async (url, token, id) => { connections.push(`remote:${url}:${token}:${id}`); return { client, error: null } },
    confirmOverwrite: async () => { onConfirm(); return confirm },
  }
  const run = (type: unknown = 'skill', ids: unknown = ['safe'], mode: unknown = 'skip', source: unknown = 'source', target: unknown = 'target') =>
    transferResourceToWorkspace(deps, event, source, target, type, ids, mode)
  return { workspaces, calls, connections, run, deps, setConfirm: (v: boolean) => { confirm = v }, setSource: (v: string) => { sourceId = v }, onConfirm: (fn: () => void) => { onConfirm = fn } }
}

describe('resource transfer', () => {
  it('exports a bounded selection on the source and imports the generated bundle on the target', async () => {
    const h = setup()
    expect(await h.run()).toEqual({ result, warnings: ['warning'] })
    expect(h.calls).toEqual([
      { channel: RPC_CHANNELS.resources.EXPORT, args: ['source', { skills: ['safe'] }] },
      { channel: RPC_CHANNELS.resources.IMPORT, args: ['remote', bundle, 'skip'] },
    ])
    expect(h.connections).toEqual(['local:source', 'remote:wss://example.test/:synthetic-secret:remote'])
  })
  it('returns null before connecting when native overwrite confirmation is canceled', async () => {
    const h = setup(); h.setConfirm(false)
    expect(await h.run('source', ['safe'], 'overwrite')).toBeNull()
    expect(h.connections).toEqual([])
  })
  it('rejects renderer bundles, unknown IDs, traversal, invalid modes and extra arguments', async () => {
    const h = setup()
    for (const call of [h.run('skill', bundle), h.run('source', ['../x']), h.run('skill', []), h.run('skill', ['x'], 'unsafe'), h.run('wrong'), h.run('skill', ['x'], 'skip', 'other')]) await expect(call).rejects.toThrow()
    await expect(transferResourceToWorkspace(h.deps, event, 'source', 'target', 'skill', ['x'], 'skip', bundle)).rejects.toThrow()
    expect(h.connections).toEqual([])
  })
  it('rejects destination changes while confirmation is open', async () => {
    const h = setup()
    h.onConfirm(() => { h.workspaces[1]!.remoteServer!.url = 'wss://other.test' })
    await expect(h.run('skill', ['safe'], 'overwrite')).rejects.toThrow('Workspace changed')
    expect(h.connections).toEqual([])
  })
  it('rejects source workspace changes during confirmation', async () => {
    const h = setup(); h.onConfirm(() => h.setSource('other'))
    await expect(h.run('skill', ['safe'], 'overwrite')).rejects.toThrow('Workspace changed')
  })
  it('chunks a large source-generated bundle to a remote target', async () => {
    const h = setup()
    const calls: string[] = []
    const large = { version: 1, resources: { skills: [] }, padding: 'x'.repeat(5 * 1024 * 1024) }
    h.deps.connectLocal = async () => ({ client: { invoke: async () => ({ bundle: large, warnings: [] }), destroy() {} }, error: null })
    h.deps.connectRemote = async () => ({ client: { invoke: async (channel) => {
      calls.push(channel)
      if (channel === RPC_CHANNELS.transfer.START) return { transferId: 'fixture' }
      if (channel === RPC_CHANNELS.transfer.COMMIT) return result
      return {}
    }, destroy() {} }, error: null })
    expect(await h.run()).toEqual({ result, warnings: [] })
    expect(calls[0]).toBe(RPC_CHANNELS.transfer.START)
    expect(calls.at(-1)).toBe(RPC_CHANNELS.transfer.COMMIT)
    expect(calls).not.toContain(RPC_CHANNELS.resources.IMPORT)
  })
  it('uses direct import for a small bundle when an older server explicitly lacks chunk support', async () => {
    const h = setup()
    const calls: string[] = []
    const large = { version: 1, resources: { skills: [] }, padding: 'x'.repeat(5 * 1024 * 1024) }
    h.deps.connectLocal = async () => ({ client: { invoke: async () => ({ bundle: large, warnings: [] }), destroy() {} }, error: null })
    h.deps.connectRemote = async () => ({ client: { invoke: async (channel) => {
      calls.push(channel)
      if (channel === RPC_CHANNELS.transfer.START) throw new Error('Channel resources:import does not support chunked transfer')
      if (channel === RPC_CHANNELS.resources.IMPORT) return result
      throw new Error('unexpected')
    }, destroy() {} }, error: null })
    expect(await h.run()).toEqual({ result, warnings: [] })
    expect(calls).toEqual([RPC_CHANNELS.transfer.START, RPC_CHANNELS.resources.IMPORT])
  })
  it('does not contact the target when export fails', async () => {
    const h = setup()
    h.deps.connectLocal = async () => ({ client: { invoke: async () => { throw new Error('synthetic-secret') }, destroy() {} }, error: null })
    await expect(h.run()).rejects.toThrow('Unable to export resources')
    expect(h.connections).toEqual([])
  })
})
