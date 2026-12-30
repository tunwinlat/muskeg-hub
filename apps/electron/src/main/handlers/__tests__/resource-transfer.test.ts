import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { importGeneratedResources, projectImportResult, transferResourceToWorkspace, validateResourceExport, type ResourceTransferDeps } from '../resource-transfer'
import type { RemoteWorkspaceLike } from '../remote-server-ops'

const bundle = { version: 1, exportedAt: 1, resources: { skills: [{ slug: 'safe', files: [{ relativePath: 'SKILL.md', contentBase64: 'eA==', size: 1 }] }] } }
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
  let hostId = 'host'
  let registration = 'generation-1'
  let onConfirm = () => {}
  const client = {
    invoke: async (channel: string, ...args: unknown[]) => {
      calls.push({ channel, args })
      if (channel === RPC_CHANNELS.server.GET_WORKSPACES) return [{ id: 'remote', name: 'Remote' }]
      return channel === RPC_CHANNELS.resources.EXPORT ? { bundle, warnings: ['warning'] } : result
    },
    destroy() {},
  }
  const deps: ResourceTransferDeps = {
    getWorkspaces: () => workspaces,
    getSourceWorkspaceId: () => sourceId,
    attachedWorkspace: async () => ({ workspaceId: sourceId, revision: 1, hostId }),
    registrationVersion: () => registration,
    connectLocal: async (id) => { connections.push(`local:${id}`); return { client, error: null } },
    connectRemote: async (url, token, id) => { connections.push(`remote:${url}:${token}:${id}`); return { client, error: null } },
    confirmOverwrite: async () => { onConfirm(); return confirm },
  }
  const run = (type: unknown = 'skill', ids: unknown = ['safe'], mode: unknown = 'skip', source: unknown = 'source', target: unknown = 'target') =>
    transferResourceToWorkspace(deps, event, source, target, type, ids, mode)
  return { workspaces, calls, connections, run, deps, setConfirm: (v: boolean) => { confirm = v }, setSource: (v: string) => { sourceId = v }, replaceDocument: () => { hostId = 'new-host' }, replaceRegistration: () => { registration = 'generation-2' }, onConfirm: (fn: () => void) => { onConfirm = fn } }
}

describe('resource transfer', () => {
  it('allows a legacy direct fallback above 10 MiB when the advertised limit has room', async () => {
    const channels: string[] = []
    const client = { getConnectionState: () => ({ maxMessageBytes: 16 * 1024 * 1024 }), destroy() {}, invoke: async (channel: string) => {
      channels.push(channel)
      if (channel === RPC_CHANNELS.transfer.START) throw new Error('Channel resources:import does not support chunked transfer')
      return result
    } }
    expect(await importGeneratedResources(client, 'remote', { payload: 'x'.repeat(11 * 1024 * 1024) }, 'skip', true, async () => {})).toEqual(result)
    expect(channels).toEqual([RPC_CHANNELS.transfer.START, RPC_CHANNELS.resources.IMPORT])
  })
  it('refuses a legacy fallback at the advertised cap and on an invalid advertised limit', async () => {
    for (const limit of [12 * 1024 * 1024, NaN]) {
      const channels: string[] = []
      const client = { getConnectionState: () => ({ maxMessageBytes: limit }), destroy() {}, invoke: async (channel: string) => {
        channels.push(channel)
        if (channel === RPC_CHANNELS.transfer.START) throw new Error('Channel resources:import does not support chunked transfer')
        return result
      } }
      await expect(importGeneratedResources(client, 'remote', { payload: 'x'.repeat(12 * 1024 * 1024) }, 'skip', true, async () => {})).rejects.toThrow()
      expect(channels).toEqual([RPC_CHANNELS.transfer.START])
    }
  })
  it('refuses two registrations for the same normalized remote workspace before confirmation or connection', async () => {
    const h = setup()
    h.workspaces[0]!.remoteServer = { url: 'wss://EXAMPLE.test:443', token: 'first', remoteWorkspaceId: 'same' }
    h.workspaces[1]!.remoteServer = { url: 'wss://example.test/', token: 'second', remoteWorkspaceId: 'same' }
    let confirmed = false
    h.onConfirm(() => { confirmed = true })
    await expect(h.run('skill', ['safe'], 'overwrite')).rejects.toThrow('same workspace')
    expect(confirmed).toBe(false)
    expect(h.connections).toEqual([])
  })
  it('allows different workspace IDs on the same normalized server', async () => {
    const h = setup()
    h.workspaces[0]!.remoteServer = { url: 'wss://EXAMPLE.test:443', token: 'first', remoteWorkspaceId: 'source-remote' }
    h.workspaces[1]!.remoteServer = { url: 'wss://example.test/', token: 'second', remoteWorkspaceId: 'target-remote' }
    const connects: string[] = []
    h.deps.connectRemote = async (_url, _token, id) => {
      connects.push(id)
      return { client: { invoke: async channel => {
        if (channel === RPC_CHANNELS.server.GET_WORKSPACES) return [{ id: 'source-remote', name: 'Source' }, { id: 'target-remote', name: 'Target' }]
        if (channel === RPC_CHANNELS.resources.EXPORT) return { bundle, warnings: [] }
        if (channel === RPC_CHANNELS.resources.IMPORT) return result
        throw new Error('unexpected')
      }, destroy() {} }, error: null }
    }
    expect(await h.run()).toEqual({ result, warnings: [] })
    expect(connects).toEqual(['source-remote', 'target-remote'])
  })
  it('maps automation importer labels to the selected IDs without returning peer labels', () => {
    const automation = { id: 'a1', name: 'Synthetic name', event: 'LabelAdd', matcher: { actions: [{}] } }
    const exported = validateResourceExport({ bundle: { version: 1, exportedAt: 1, resources: { automations: [automation] } }, warnings: [] }, 'automations', ['a1'])
    const projected = projectImportResult({ ...result, skills: { imported: [], skipped: [], failed: [], warnings: [] }, automations: { imported: ['Synthetic name'], skipped: [], failed: [], warnings: [] } }, 'automations', exported.resultIds)
    expect(projected.automations.imported).toEqual(['a1'])
    expect(JSON.stringify(projected)).not.toContain('Synthetic name')
    const duplicate = { ...automation, id: 'a2' }
    expect(() => validateResourceExport({ bundle: { version: 1, exportedAt: 1, resources: { automations: [automation, duplicate] } }, warnings: [] }, 'automations', ['a1', 'a2'])).toThrow('Invalid resource export')
  })
  it('refuses import results that add or omit resource IDs', () => {
    const exported = validateResourceExport({ bundle, warnings: [] }, 'skills', ['safe'])
    for (const imported of [['other'], []]) {
      expect(() => projectImportResult({ ...result, skills: { imported, skipped: [], failed: [], warnings: [] } }, 'skills', exported.resultIds)).toThrow('Invalid import result')
    }
  })
  it('exports a bounded selection on the source and imports the generated bundle on the target', async () => {
    const h = setup()
    expect(await h.run()).toEqual({ result, warnings: ['Some resources could not be exported or were adjusted.'] })
    expect(h.calls.filter(c => c.channel !== RPC_CHANNELS.server.GET_WORKSPACES)).toEqual([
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
    const large = { ...bundle, resources: { skills: [{ slug: 'safe', files: [{ relativePath: 'SKILL.md', contentBase64: Buffer.alloc(4 * 1024 * 1024).toString('base64'), size: 4 * 1024 * 1024 }] }] } }
    h.deps.connectLocal = async () => ({ client: { invoke: async () => ({ bundle: large, warnings: [] }), destroy() {} }, error: null })
    h.deps.connectRemote = async () => ({ client: { invoke: async (channel) => {
      calls.push(channel)
      if (channel === RPC_CHANNELS.server.GET_WORKSPACES) return [{ id: 'remote', name: 'Remote' }]
      if (channel === RPC_CHANNELS.transfer.START) return { transferId: 'fixture' }
      if (channel === RPC_CHANNELS.transfer.COMMIT) return result
      return {}
    }, destroy() {} }, error: null })
    expect(await h.run()).toEqual({ result, warnings: [] })
    expect(calls).toContain(RPC_CHANNELS.transfer.START)
    expect(calls.at(-1)).toBe(RPC_CHANNELS.transfer.COMMIT)
    expect(calls).not.toContain(RPC_CHANNELS.resources.IMPORT)
  })
  it('uses direct import for a small bundle when an older server explicitly lacks chunk support', async () => {
    const h = setup()
    const calls: string[] = []
    const large = { ...bundle, resources: { skills: [{ slug: 'safe', files: [{ relativePath: 'SKILL.md', contentBase64: Buffer.alloc(4 * 1024 * 1024).toString('base64'), size: 4 * 1024 * 1024 }] }] } }
    h.deps.connectLocal = async () => ({ client: { invoke: async () => ({ bundle: large, warnings: [] }), destroy() {} }, error: null })
    h.deps.connectRemote = async () => ({ client: { invoke: async (channel) => {
      calls.push(channel)
      if (channel === RPC_CHANNELS.server.GET_WORKSPACES) return [{ id: 'remote', name: 'Remote' }]
      if (channel === RPC_CHANNELS.transfer.START) throw new Error('Channel resources:import does not support chunked transfer')
      if (channel === RPC_CHANNELS.resources.IMPORT) return result
      throw new Error('unexpected')
    }, destroy() {} }, error: null })
    expect(await h.run()).toEqual({ result, warnings: [] })
    expect(calls.filter(channel => channel !== RPC_CHANNELS.server.GET_WORKSPACES)).toEqual([RPC_CHANNELS.transfer.START, RPC_CHANNELS.resources.IMPORT])
  })
  it('never falls back to direct import after an uncertain chunk commit', async () => {
    const h = setup()
    const calls: string[] = []
    const large = { ...bundle, resources: { skills: [{ slug: 'safe', files: [{ relativePath: 'SKILL.md', contentBase64: Buffer.alloc(4 * 1024 * 1024).toString('base64'), size: 4 * 1024 * 1024 }] }] } }
    h.deps.connectLocal = async () => ({ client: { invoke: async () => ({ bundle: large, warnings: [] }), destroy() {} }, error: null })
    h.deps.connectRemote = async () => ({ client: { invoke: async (channel) => {
      calls.push(channel)
      if (channel === RPC_CHANNELS.server.GET_WORKSPACES) return [{ id: 'remote', name: 'Remote' }]
      if (channel === RPC_CHANNELS.transfer.START) return { transferId: 'fixture' }
      if (channel === RPC_CHANNELS.transfer.COMMIT) throw new Error('Channel resources:import does not support chunked transfer')
      return {}
    }, destroy() {} }, error: null })
    await expect(h.run()).rejects.toThrow('Resource import could not be confirmed')
    expect(calls).toContain(RPC_CHANNELS.transfer.COMMIT)
    expect(calls).not.toContain(RPC_CHANNELS.resources.IMPORT)
  })
  it('does not contact the target when export fails', async () => {
    const h = setup()
    h.deps.connectLocal = async () => ({ client: { invoke: async () => { throw new Error('synthetic-secret') }, destroy() {} }, error: null })
    await expect(h.run()).rejects.toThrow('Unable to export resources')
    expect(h.connections).toEqual([])
  })
  it('refuses unselected, wrong-kind, duplicate and malformed exports before contacting the target', async () => {
    const cases = [
      { ...bundle, resources: { skills: [{ ...bundle.resources.skills[0], slug: 'other' }] } },
      { ...bundle, resources: { sources: [] } },
      { ...bundle, resources: { skills: [bundle.resources.skills[0], bundle.resources.skills[0]] } },
      { ...bundle, resources: { skills: [{ slug: 'safe', files: [] }] } },
    ]
    for (const bad of cases) {
      const h = setup()
      h.deps.connectLocal = async () => ({ client: { invoke: async () => ({ bundle: bad, warnings: [] }), destroy() {} }, error: null })
      await expect(h.run()).rejects.toThrow('Invalid resource export')
      expect(h.connections).toEqual([])
    }
  })
  it('does not write after the document or registration changes during target connection', async () => {
    for (const change of ['document', 'registration'] as const) {
      const h = setup()
      h.deps.connectRemote = async () => {
        if (change === 'document') h.replaceDocument(); else h.replaceRegistration()
        return { client: { invoke: async () => { throw new Error('must not write') }, destroy() {} }, error: null }
      }
      await expect(h.run()).rejects.toThrow('Resource import could not be confirmed')
    }
  })
  it('returns declared result fields and generic diagnostics only', async () => {
    const h = setup()
    h.deps.connectRemote = async () => ({ client: { invoke: async (channel) => channel === RPC_CHANNELS.server.GET_WORKSPACES
      ? [{ id: 'remote', name: 'Remote' }]
      : { ...result, skills: { imported: [], skipped: [], failed: [{ id: 'safe', error: 'synthetic-secret' }], warnings: ['synthetic-secret'], extra: 'synthetic-secret' }, extra: 'synthetic-secret' }, destroy() {} }, error: null })
    const response = await h.run()
    expect(response?.result.skills.failed).toEqual([{ id: 'safe', error: 'Import failed' }])
    expect(response?.result.skills.warnings).toEqual(['Some resources reported warnings.'])
    expect(JSON.stringify(response)).not.toContain('synthetic-secret')
  })
  it('aborts a chunked transfer when its document changes before a chunk or commit', async () => {
    const h = setup()
    const channels: string[] = []
    const large = { ...bundle, resources: { skills: [{ slug: 'safe', files: [{ relativePath: 'SKILL.md', contentBase64: Buffer.alloc(4 * 1024 * 1024).toString('base64'), size: 4 * 1024 * 1024 }] }] } }
    h.deps.connectLocal = async () => ({ client: { invoke: async () => ({ bundle: large, warnings: [] }), destroy() {} }, error: null })
    h.deps.connectRemote = async () => ({ client: { invoke: async (channel) => {
      channels.push(channel)
      if (channel === RPC_CHANNELS.server.GET_WORKSPACES) return [{ id: 'remote', name: 'Remote' }]
      if (channel === RPC_CHANNELS.transfer.START) { h.replaceDocument(); return { transferId: 'fixture' } }
      if (channel === RPC_CHANNELS.transfer.ABORT) return { aborted: true }
      throw new Error('unexpected write')
    }, destroy() {} }, error: null })
    await expect(h.run()).rejects.toThrow('Resource import could not be confirmed')
    expect(channels).toContain(RPC_CHANNELS.transfer.ABORT)
    expect(channels).not.toContain(RPC_CHANNELS.transfer.CHUNK)
    expect(channels).not.toContain(RPC_CHANNELS.transfer.COMMIT)
  })
})
