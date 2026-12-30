import { describe, expect, it } from 'bun:test'
import { sendResourceToTarget } from '../send-resource-import'

const bundle = { version: 1 } as any
const result = { sources: { imported: ['a'], skipped: [] } } as any

function fakeApi() {
  const calls: Array<{ fn: string; args: unknown[] }> = []
  return { calls, api: {
    exportResources: async (...args: unknown[]) => { calls.push({ fn: 'exportResources', args }); return { bundle, warnings: ['warning'] } },
    importResources: async (...args: unknown[]) => { calls.push({ fn: 'importResources', args }); return result },
    transferResourceToWorkspace: async (...args: unknown[]) => { calls.push({ fn: 'transferResourceToWorkspace', args }); return { result, warnings: [] } },
  } as any }
}

describe('sendResourceToTarget', () => {
  it('sends identifiers only to the trusted remote transfer operation', async () => {
    const { api, calls } = fakeApi()
    const target = { id: 'remote', remoteServer: { url: 'wss://example.test', hasToken: true, remoteWorkspaceId: 'rw' } }
    expect(await sendResourceToTarget(api, { id: 'source' }, target, 'skill', ['one'], 'skip')).toEqual({ result, warnings: [] })
    expect(calls).toEqual([{ fn: 'transferResourceToWorkspace', args: ['source', 'remote', 'skill', ['one'], 'skip'] }])
  })

  it('retains the local export and import pipeline for each resource type', async () => {
    for (const [type, key] of [['source', 'sources'], ['skill', 'skills'], ['automation', 'automations']] as const) {
      const { api, calls } = fakeApi()
      expect(await sendResourceToTarget(api, { id: 'source' }, { id: 'local' }, type, ['one'], 'skip')).toEqual({ result, warnings: ['warning'] })
      expect(calls).toEqual([{ fn: 'exportResources', args: ['source', { [key]: ['one'] }] }, { fn: 'importResources', args: ['local', bundle, 'skip'] }])
    }
  })

  it('routes a remote source to a local target through the trusted operation', async () => {
    const { api, calls } = fakeApi()
    const source = { id: 'source', remoteServer: { url: 'wss://example.test', hasToken: true, remoteWorkspaceId: 'rw' } }
    expect(await sendResourceToTarget(api, source, { id: 'local' }, 'automation', ['one'], 'skip')).toEqual({ result, warnings: [] })
    expect(calls).toEqual([{ fn: 'transferResourceToWorkspace', args: ['source', 'local', 'automation', ['one'], 'skip'] }])
  })

  it('propagates remote refusal without falling back to renderer export', async () => {
    const { api, calls } = fakeApi()
    api.transferResourceToWorkspace = async () => { throw new Error('Cancelled') }
    await expect(sendResourceToTarget(api, { id: 'source' }, { id: 'remote', remoteServer: {} } as any, 'source', ['one'], 'skip')).rejects.toThrow('Cancelled')
    expect(calls).toEqual([])
  })
  it('preserves cancellation without retrying or exporting a bundle', async () => {
    const { api, calls } = fakeApi()
    api.transferResourceToWorkspace = async (...args: unknown[]) => { calls.push({ fn: 'transferResourceToWorkspace', args }); return null }
    const target = { id: 'remote', remoteServer: { url: 'wss://example.test', hasToken: true, remoteWorkspaceId: 'rw' } }
    expect(await sendResourceToTarget(api, { id: 'source' }, target, 'skill', ['one'], 'skip')).toBeNull()
    expect(calls).toEqual([{ fn: 'transferResourceToWorkspace', args: ['source', 'remote', 'skill', ['one'], 'skip'] }])
  })

  it('handles null before success and completion callbacks in the dialog', async () => {
    const source = await Bun.file(new URL('../SendResourceToWorkspaceDialog.tsx', import.meta.url)).text()
    expect(source).toMatch(/if \(transfer === null\) \{[\s\S]*?toast\.info[\s\S]*?return\s*\}/)
    expect(source.indexOf('if (transfer === null)')).toBeLessThan(source.indexOf('toast.success('))
    expect(source.indexOf('if (transfer === null)')).toBeLessThan(source.indexOf('onTransferComplete?.()'))
  })

})
