import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { transferThinResources, type ThinTransferDeps } from '../thin-resource-transfer'

const event = { sender: { id: 1 } } as never
const bundle = { version: 1, exportedAt: 1, resources: { skills: [] } }
const bucket = { imported: [], skipped: [], failed: [], warnings: [] }
const result = { sources: bucket, skills: bucket, automations: bucket }

function setup() {
  const calls: Array<{ channel: string; args: unknown[] }> = []
  const connects: string[] = []
  let revision = 1
  let confirm = true
  let onConfirm = () => {}
  let workspaces: unknown[] = [{ id: 'source', name: 'Source' }, { id: 'target', name: 'Target' }]
  const client = { invoke: async (channel: string, ...args: unknown[]) => {
    calls.push({ channel, args })
    if (channel === RPC_CHANNELS.server.GET_WORKSPACES) return workspaces
    if (channel === RPC_CHANNELS.resources.EXPORT) return { bundle, warnings: ['notice'] }
    if (channel === RPC_CHANNELS.resources.IMPORT) return result
    throw new Error('unexpected')
  }, destroy() {} }
  const deps: ThinTransferDeps = {
    attachedWorkspace: async () => ({ workspaceId: 'source', revision, hostId: 'host' }),
    connect: async (id) => { connects.push(id); return { client, error: null } },
    confirmOverwrite: async () => { onConfirm(); return confirm },
  }
  const run = (source: unknown = 'source', target: unknown = 'target', mode: unknown = 'skip', ...extra: unknown[]) => transferThinResources(deps, event, source, target, 'skill', ['safe'], mode, ...extra)
  return { deps, calls, connects, run, setWorkspaces: (value: unknown[]) => { workspaces = value }, setConfirm: (value: boolean) => { confirm = value }, onConfirm: (fn: () => void) => { onConfirm = fn }, switchWorkspace: () => { revision++ } }
}

describe('thin client resource transfer', () => {
  it('uses fixed same-server discovery and transfers the source-generated selection', async () => {
    const h = setup()
    expect(await h.run()).toEqual({ result, warnings: ['Some resources could not be exported or were adjusted.'] })
    expect(h.connects).toEqual(['source'])
    expect(h.calls.filter(c => c.channel === RPC_CHANNELS.resources.EXPORT)).toEqual([{ channel: RPC_CHANNELS.resources.EXPORT, args: ['source', { skills: ['safe'] }] }])
    expect(h.calls.filter(c => c.channel === RPC_CHANNELS.resources.IMPORT)).toEqual([{ channel: RPC_CHANNELS.resources.IMPORT, args: ['target', bundle, 'skip'] }])
  })
  it('refuses an unknown or remote nested target before export', async () => {
    const h = setup(); h.setWorkspaces([{ id: 'source', name: 'Source' }, { id: 'target', name: 'Target', remoteServer: { token: 'synthetic-secret' } }])
    await expect(h.run()).rejects.toThrow('Unknown workspace')
    expect(h.calls.some(c => c.channel === RPC_CHANNELS.resources.EXPORT)).toBe(false)
  })
  it('refuses a legacy name collision before export', async () => {
    const h = setup(); h.setWorkspaces([{ id: 'other', name: 'target' }, { id: 'source', name: 'Source' }, { id: 'target', name: 'Target' }])
    await expect(h.run()).rejects.toThrow('Unknown workspace')
    expect(h.calls.some(c => c.channel === RPC_CHANNELS.resources.EXPORT)).toBe(false)
  })
  it('returns null on native cancel and refuses a changed attachment', async () => {
    const canceled = setup(); canceled.setConfirm(false)
    expect(await canceled.run('source', 'target', 'overwrite')).toBeNull()
    expect(canceled.calls.some(c => c.channel === RPC_CHANNELS.resources.EXPORT)).toBe(false)
    const changed = setup(); changed.onConfirm(changed.switchWorkspace)
    await expect(changed.run('source', 'target', 'overwrite')).rejects.toThrow('Workspace changed')
    expect(changed.calls.some(c => c.channel === RPC_CHANNELS.resources.EXPORT)).toBe(false)
  })
  it('rechecks the attachment after post-confirmation discovery before export', async () => {
    const h = setup()
    let discoveries = 0
    let exported = false
    h.deps.connect = async () => ({ client: { invoke: async channel => {
      if (channel === RPC_CHANNELS.server.GET_WORKSPACES) {
        discoveries++
        if (discoveries === 4) h.switchWorkspace()
        return [{ id: 'source', name: 'Source' }, { id: 'target', name: 'Target' }]
      }
      if (channel === RPC_CHANNELS.resources.EXPORT) exported = true
      throw new Error('unexpected')
    }, destroy() {} }, error: null })
    await expect(h.run('source', 'target', 'overwrite')).rejects.toThrow('Workspace changed')
    expect(exported).toBe(false)
  })
  it('refuses a different active source and any extra renderer arguments', async () => {
    const h = setup()
    await expect(h.run('different')).rejects.toThrow('Source workspace is not active')
    await expect(h.run('source', 'target', 'skip', { url: 'wss://other.test' })).rejects.toThrow('Invalid workspace selection')
    expect(h.connects).toEqual([])
  })
})
