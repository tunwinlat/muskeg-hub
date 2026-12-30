import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { ResourceImportResult } from '@craft-agent/shared/resources'
import type { IpcEventLike } from '../renderer-transport/types'
import type { RemoteClientLike } from './remote-server-ops'
import { importGeneratedResources, projectImportResult, requireDiscoveredWorkspace, validateResourceExport, validateTransferSelection } from './resource-transfer'

export interface ThinTransferDeps {
  attachedWorkspace(event: IpcEventLike): Promise<{ workspaceId: string; revision: string | number; hostId: string } | null>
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
      await requireDiscoveredWorkspace(client!, sourceId)
      return requireDiscoveredWorkspace(client!, targetId)
    }
    await checkAttached()
    const target = await discover()
    await checkAttached()
    if (mode === 'overwrite' && !(await deps.confirmOverwrite(event, target))) return null
    await checkAttached()
    await discover()
    await checkAttached()
    let raw: unknown
    try { raw = await client.invoke(RPC_CHANNELS.resources.EXPORT, sourceId, { [key]: ids }) } catch { throw new Error('Unable to export resources') }
    const exported = validateResourceExport(raw, key, ids)
    await checkAttached()
    await discover()
    try {
      const beforeWrite = async () => { await checkAttached(); await discover(); await checkAttached() }
      const result = await importGeneratedResources(client, targetId, exported.bundle, mode, true, beforeWrite)
      return { result: projectImportResult(result, key, exported.resultIds), warnings: exported.warnings }
    } catch { throw new Error('Resource import could not be confirmed; changes may have been applied') }
  } finally { client.destroy() }
}
