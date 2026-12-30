import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { normalizeRemoteWorkspaceUrl, validateRemoteWorkspaceConfig } from '@craft-agent/shared/config'
import type { ResourceImportResult } from '@craft-agent/shared/resources'
import type { IpcEventLike } from '../renderer-transport/types'
import type { RemoteClientLike, RemoteWorkspaceLike } from './remote-server-ops'
import { CHUNKED_TRANSFER_THRESHOLD, invokeChunked, prepareChunkedPayload } from '../chunked-rpc'
import type { WsRpcClient } from '../../transport/client'

export interface ResourceTransferDeps {
  getWorkspaces(): RemoteWorkspaceLike[]
  getSourceWorkspaceId(event: IpcEventLike): string | null
  connectLocal(workspaceId: string): Promise<{ client: RemoteClientLike | null; error: string | null }>
  connectRemote(url: string, token: string, workspaceId: string): Promise<{ client: RemoteClientLike | null; error: string | null }>
  confirmOverwrite(event: IpcEventLike, target: RemoteWorkspaceLike): Promise<boolean>
}

const MAX_BUNDLE_BYTES = 100 * 1024 * 1024
const types = { source: 'sources', skill: 'skills', automation: 'automations' } as const

function id(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || value === '.' || value === '..' || /[\/\\\u0000-\u001f\u007f<>:"|?*]/.test(value)) throw new Error('Invalid resource selection')
  return value
}

/** The renderer supplies selection only. Both export and import run on the owning servers. */
export async function transferResourceToWorkspace(
  deps: ResourceTransferDeps, event: IpcEventLike, sourceArg: unknown, targetArg: unknown,
  typeArg: unknown, idsArg: unknown, modeArg: unknown, ...extra: unknown[]
): Promise<{ result: ResourceImportResult; warnings: string[] } | null> {
  if (extra.length || typeof sourceArg !== 'string' || typeof targetArg !== 'string' || !sourceArg || !targetArg || sourceArg.length > 256 || targetArg.length > 256) throw new Error('Invalid workspace selection')
  if (deps.getSourceWorkspaceId(event) !== sourceArg) throw new Error('Source workspace is not active')
  if (typeof typeArg !== 'string' || !Object.hasOwn(types, typeArg)) throw new Error('Invalid resource type')
  if (!Array.isArray(idsArg) || idsArg.length === 0 || idsArg.length > 200) throw new Error('Invalid resource selection')
  const ids = idsArg.map(id)
  if ((typeArg === 'source' || typeArg === 'skill') && ids.some(value => value.startsWith('.'))) throw new Error('Invalid resource selection')
  if (new Set(ids).size !== ids.length) throw new Error('Invalid resource selection')
  if (modeArg !== 'skip' && modeArg !== 'overwrite') throw new Error('Invalid import mode')
  const workspaces = deps.getWorkspaces()
  const foundSource = workspaces.find(w => w.id === sourceArg)
  const foundTarget = workspaces.find(w => w.id === targetArg)
  if (!foundSource || !foundTarget || foundSource.id === foundTarget.id) throw new Error('Unknown workspace')
  const source = { ...foundSource, remoteServer: foundSource.remoteServer ? { ...foundSource.remoteServer } : null }
  const target = { ...foundTarget, remoteServer: foundTarget.remoteServer ? { ...foundTarget.remoteServer } : null }
  // Validate stored values before connecting; never surface rejected URL or token values.
  const sourceRemote = source.remoteServer ? validateRemoteWorkspaceConfig(source.remoteServer) : null
  const targetRemote = target.remoteServer ? validateRemoteWorkspaceConfig(target.remoteServer) : null
  if (targetRemote && modeArg === 'overwrite' && !(await deps.confirmOverwrite(event, target))) return null
  // The native dialog yields control: do not use a destination that changed while it was open.
  const same = (original: RemoteWorkspaceLike, remote: typeof sourceRemote) => {
    const now = deps.getWorkspaces().find(w => w.id === original.id)
    if (!now || now.rootPath !== original.rootPath || !!now.remoteServer !== !!remote) return false
    if (!remote) return true
    try {
      const cfg = validateRemoteWorkspaceConfig(now.remoteServer)
      return normalizeRemoteWorkspaceUrl(cfg.url) === remote.url && cfg.token === remote.token && cfg.remoteWorkspaceId === remote.remoteWorkspaceId
    } catch { return false }
  }
  if (deps.getSourceWorkspaceId(event) !== sourceArg || !same(source, sourceRemote) || !same(target, targetRemote)) throw new Error('Workspace changed during transfer')
  const connect = async (workspace: RemoteWorkspaceLike, remote: typeof sourceRemote) => {
    let connection: { client: RemoteClientLike | null; error: string | null }
    try { connection = remote ? await deps.connectRemote(remote.url, remote.token, remote.remoteWorkspaceId) : await deps.connectLocal(workspace.id) }
    catch { throw new Error('Unable to connect to workspace') }
    if (!connection.client) throw new Error('Unable to connect to workspace')
    return connection.client
  }
  const sourceClient = await connect(source, sourceRemote)
  let exported: any
  try {
    exported = await sourceClient.invoke(RPC_CHANNELS.resources.EXPORT, sourceRemote?.remoteWorkspaceId ?? source.id, { [types[typeArg as keyof typeof types]]: ids })
  } catch { throw new Error('Unable to export resources') } finally { sourceClient.destroy() }
  if (!exported || typeof exported !== 'object' || !exported.bundle || exported.bundle.version !== 1 || !exported.bundle.resources || !Array.isArray(exported.warnings) || !exported.warnings.every((w: unknown) => typeof w === 'string')) throw new Error('Invalid resource export')
  try { if (Buffer.byteLength(JSON.stringify(exported.bundle)) > MAX_BUNDLE_BYTES) throw new Error() } catch { throw new Error('Invalid resource export') }
  // Recheck after export too, so it cannot authorize a changed destination.
  if (!same(source, sourceRemote) || !same(target, targetRemote) || deps.getSourceWorkspaceId(event) !== sourceArg) throw new Error('Workspace changed during transfer')
  const targetClient = await connect(target, targetRemote)
  try {
    const args = [targetRemote?.remoteWorkspaceId ?? target.id, exported.bundle, modeArg]
    let result: unknown
    if (targetRemote && Buffer.byteLength(JSON.stringify(exported.bundle)) >= CHUNKED_TRANSFER_THRESHOLD) {
      const safeClient = { invoke: async (channel: string, ...params: unknown[]) => {
        try { return await targetClient.invoke(channel, ...params) } catch { throw new Error('Remote transfer failed') }
      } } as WsRpcClient
      result = await invokeChunked(safeClient, RPC_CHANNELS.resources.IMPORT, args, 1, undefined, prepareChunkedPayload(exported.bundle))
    } else {
      result = await targetClient.invoke(RPC_CHANNELS.resources.IMPORT, ...args)
    }
    return { result: result as ResourceImportResult, warnings: exported.warnings }
  } catch { throw new Error('Unable to import resources') } finally { targetClient.destroy() }
}
