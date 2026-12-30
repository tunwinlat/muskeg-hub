import { describe, expect, it } from 'bun:test'
import { sendResourceToTarget } from '../send-resource-import'

const bundle = { version: 1 } as any
const result = { sources: { imported: ['a'], skipped: [] } } as any

function fakeApi() {
  const calls: Array<{ fn: string; args: unknown[] }> = []
  return { calls, api: {
    getTransportConnectionState: async () => ({ mode: 'local' }),
    exportResources: async (...args: unknown[]) => { calls.push({ fn: 'exportResources', args }); return { bundle, warnings: ['warning'] } },
    importResources: async (...args: unknown[]) => { calls.push({ fn: 'importResources', args }); return result },
    transferResourceToWorkspace: async (...args: unknown[]) => { calls.push({ fn: 'transferResourceToWorkspace', args }); return { result, warnings: [] } },
  } as any }
}

describe('sendResourceToTarget', () => {
  it('sends identifiers only to the trusted remote transfer operation', async () => {
    const { api, calls } = fakeApi()
    const target = { id: 'remote', remoteServer: { url: 'wss://example.test', hasToken: true, remoteWorkspaceId: 'rw' } }
    expect(await sendResourceToTarget(api, { id: 'source' }, target, 'skill', ['one'], 'skip', false)).toEqual({ result, warnings: [] })
    expect(calls).toEqual([{ fn: 'transferResourceToWorkspace', args: ['source', 'remote', 'skill', ['one'], 'skip'] }])
  })

  it('retains the local export and import pipeline for each resource type', async () => {
    for (const [type, key] of [['source', 'sources'], ['skill', 'skills'], ['automation', 'automations']] as const) {
      const { api, calls } = fakeApi()
      expect(await sendResourceToTarget(api, { id: 'source' }, { id: 'local' }, type, ['one'], 'skip', false)).toEqual({ result, warnings: ['warning'] })
      expect(calls).toEqual([{ fn: 'exportResources', args: ['source', { [key]: ['one'] }] }, { fn: 'importResources', args: ['local', bundle, 'skip'] }])
    }
  })

  it('routes a remote source to a local target through the trusted operation', async () => {
    const { api, calls } = fakeApi()
    const source = { id: 'source', remoteServer: { url: 'wss://example.test', hasToken: true, remoteWorkspaceId: 'rw' } }
    expect(await sendResourceToTarget(api, source, { id: 'local' }, 'automation', ['one'], 'skip', false)).toEqual({ result, warnings: [] })
    expect(calls).toEqual([{ fn: 'transferResourceToWorkspace', args: ['source', 'local', 'automation', ['one'], 'skip'] }])
  })

  it('routes thin-client local-looking workspaces through main without exporting', async () => {
    const { api, calls } = fakeApi()
    api.getTransportConnectionState = async () => ({ mode: 'remote' })
    expect(await sendResourceToTarget(api, { id: 'source' }, { id: 'local' }, 'skill', ['one'], 'skip', false)).toEqual({ result, warnings: [] })
    expect(calls).toEqual([{ fn: 'transferResourceToWorkspace', args: ['source', 'local', 'skill', ['one'], 'skip'] }])
  })

  it('does not fall back to export if desktop transport state cannot be determined', async () => {
    const { api, calls } = fakeApi()
    api.getTransportConnectionState = async () => { throw new Error('disconnected') }
    await expect(sendResourceToTarget(api, { id: 'source' }, { id: 'local' }, 'skill', ['one'], 'skip', false)).rejects.toThrow('disconnected')
    expect(calls).toEqual([])
  })

  it('retains browser local export and import without checking desktop transport', async () => {
    const { api, calls } = fakeApi()
    api.getTransportConnectionState = async () => { throw new Error('unexpected') }
    await sendResourceToTarget(api, { id: 'source' }, { id: 'local' }, 'skill', ['one'], 'skip', true)
    expect(calls.map(call => call.fn)).toEqual(['exportResources', 'importResources'])
  })

  it('propagates remote refusal without falling back to renderer export', async () => {
    const { api, calls } = fakeApi()
    api.transferResourceToWorkspace = async () => { throw new Error('Cancelled') }
    await expect(sendResourceToTarget(api, { id: 'source' }, { id: 'remote', remoteServer: {} } as any, 'source', ['one'], 'skip', false)).rejects.toThrow('Cancelled')
    expect(calls).toEqual([])
  })
  it('preserves cancellation without retrying or exporting a bundle', async () => {
    const { api, calls } = fakeApi()
    api.transferResourceToWorkspace = async (...args: unknown[]) => { calls.push({ fn: 'transferResourceToWorkspace', args }); return null }
    const target = { id: 'remote', remoteServer: { url: 'wss://example.test', hasToken: true, remoteWorkspaceId: 'rw' } }
    expect(await sendResourceToTarget(api, { id: 'source' }, target, 'skill', ['one'], 'skip', false)).toBeNull()
    expect(calls).toEqual([{ fn: 'transferResourceToWorkspace', args: ['source', 'remote', 'skill', ['one'], 'skip'] }])
  })

  it('handles null before success and completion callbacks in the dialog', async () => {
    const source = await Bun.file(new URL('../SendResourceToWorkspaceDialog.tsx', import.meta.url)).text()
    expect(source).toMatch(/if \(transfer === null\) \{[\s\S]*?toast\.info[\s\S]*?return\s*\}/)
    expect(source.indexOf('if (transfer === null)')).toBeLessThan(source.indexOf('toast.success('))
    expect(source.indexOf('if (transfer === null)')).toBeLessThan(source.indexOf('onTransferComplete?.()'))
  })

})
