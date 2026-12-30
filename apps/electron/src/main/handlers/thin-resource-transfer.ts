import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { ResourceImportResult } from '@craft-agent/shared/resources'
import type { IpcEventLike } from '../renderer-transport/types'
import type { RemoteClientLike } from './remote-server-ops'
import { importGeneratedResources, validateResourceExport, validateTransferSelection } from './resource-transfer'

export interface ThinTransferDeps {
  attachedWorkspace(event: IpcEventLike): Promise<{ workspaceId: string; revision: number; hostId: string } | null>
  connect(workspaceId: string): Promise<{ client: RemoteClientLike | null; error: string | null }>
  confirmOverwrite(event: IpcEventLike, target: { id: string; name: string }): Promise<boolean>
}

/** The configured thin-client server is the only possible source and destination. */
export async function transferThinResources(
  deps: ThinTransferDeps, event: IpcEventLike, sourceArg: unknown, targetArg: unknown,
  typeArg: unknown, idsArg: unknown, modeArg: unknown, ...extra: unknown[]
): Promise<{ result: ResourceImportResult; warnings: string[] } | null> {
  const { sourceId, targetId, key, ids, mode } = validateTransferSelection(sourceArg, targetArg, typeArg, idsArg, modeArg, extra)
  const witness = await deps.attachedWorkspace(event)
  if (!witness || witness.workspaceId !== sourceId) throw new Error('Source workspace is not active')
  let client: RemoteClientLike | null
  try { ({ client } = await deps.connect(sourceId)) } catch { throw new Error('Unable to connect to workspace') }
  if (!client) throw new Error('Unable to connect to workspace')
  try {
    const checkAttached = async () => {
      const current = await deps.attachedWorkspace(event)
      if (!current || current.workspaceId !== sourceId || current.revision !== witness.revision || current.hostId !== witness.hostId) throw new Error('Workspace changed during transfer')
    }
    const discover = async () => {
      let response: unknown
      try { response = await client!.invoke(RPC_CHANNELS.server.GET_WORKSPACES) } catch { throw new Error('Unable to discover workspaces') }
      if (!Array.isArray(response)) throw new Error('Invalid workspace discovery response')
      const entries = response.filter((item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object')
      const find = (id: string) => entries.filter(item => item.id === id && !item.remoteServer)
      const source = find(sourceId), target = find(targetId)
      if (source.length !== 1 || target.length !== 1 || typeof target[0]!.name !== 'string' || target[0]!.name.length > 200) throw new Error('Unknown workspace')
      return { id: targetId, name: target[0]!.name as string }
    }
    const target = await discover()
    if (mode === 'overwrite' && !(await deps.confirmOverwrite(event, target))) return null
    await checkAttached()
    await discover()
    let raw: unknown
    try { raw = await client.invoke(RPC_CHANNELS.resources.EXPORT, sourceId, { [key]: ids }) } catch { throw new Error('Unable to export resources') }
    const exported = validateResourceExport(raw)
    await checkAttached()
    await discover()
    try {
      const result = await importGeneratedResources(client, targetId, exported.bundle, mode, true)
      return { result, warnings: exported.warnings }
    } catch { throw new Error('Unable to import resources') }
  } finally { client.destroy() }
}
