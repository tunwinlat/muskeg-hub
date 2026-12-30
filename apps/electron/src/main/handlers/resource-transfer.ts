import { DEFAULT_MAX_MESSAGE_BYTES, NODE_WS_MAX_MESSAGE_BYTES, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { normalizeRemoteWorkspaceUrl, validateRemoteWorkspaceConfig } from '@craft-agent/shared/config'
import { validateResourceBundle, type ResourceImportResult } from '@craft-agent/shared/resources'
import type { IpcEventLike } from '../renderer-transport/types'
import type { RemoteClientLike, RemoteWorkspaceLike } from './remote-server-ops'
import { CHUNKED_TRANSFER_THRESHOLD, invokeChunked, prepareChunkedPayload } from '../chunked-rpc'
import type { WsRpcClient } from '../../transport/client'

export interface ResourceTransferDeps {
  getWorkspaces(): RemoteWorkspaceLike[]
  getSourceWorkspaceId(event: IpcEventLike): string | null
  attachedWorkspace(event: IpcEventLike): Promise<{ workspaceId: string; revision: string | number; hostId: string } | null>
  registrationVersion(): string | null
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

export function validateTransferSelection(sourceArg: unknown, targetArg: unknown, typeArg: unknown, idsArg: unknown, modeArg: unknown, extra: unknown[]) {
  if (extra.length || typeof sourceArg !== 'string' || typeof targetArg !== 'string' || !sourceArg || !targetArg || sourceArg.length > 256 || targetArg.length > 256 || sourceArg === targetArg) throw new Error('Invalid workspace selection')
  if (typeof typeArg !== 'string' || !Object.hasOwn(types, typeArg)) throw new Error('Invalid resource type')
  if (!Array.isArray(idsArg) || idsArg.length === 0 || idsArg.length > 200) throw new Error('Invalid resource selection')
  const ids = idsArg.map(id)
  if ((typeArg === 'source' || typeArg === 'skill') && ids.some(value => value.startsWith('.'))) throw new Error('Invalid resource selection')
  if (new Set(ids).size !== ids.length) throw new Error('Invalid resource selection')
  if (modeArg !== 'skip' && modeArg !== 'overwrite') throw new Error('Invalid import mode')
  return { sourceId: sourceArg, targetId: targetArg, key: types[typeArg as keyof typeof types], ids, mode: modeArg as 'skip' | 'overwrite' }
}

export function validateResourceExport(exported: any, key: 'sources' | 'skills' | 'automations', ids: string[]): { bundle: unknown; warnings: string[]; resultIds: Map<string, string> } {
  if (!exported || typeof exported !== 'object' || !exported.bundle || exported.bundle.version !== 1 || !exported.bundle.resources || !Array.isArray(exported.warnings) || !exported.warnings.every((w: unknown) => typeof w === 'string')) throw new Error('Invalid resource export')
  try { if (Buffer.byteLength(JSON.stringify(exported.bundle)) > MAX_BUNDLE_BYTES) throw new Error() } catch { throw new Error('Invalid resource export') }
  const resources = exported.bundle.resources
  if (!resources || typeof resources !== 'object' || Array.isArray(resources) || Object.keys(resources).some(k => k !== key) || !Array.isArray(resources[key])) throw new Error('Invalid resource export')
  const selected = new Set(ids)
  const seen = new Set<string>()
  const resultIds = new Map<string, string>()
  for (const entry of resources[key]) {
    const entryId = entry && typeof entry === 'object' ? (key === 'automations' ? entry.id : entry.slug) : undefined
    if (typeof entryId !== 'string' || !selected.has(entryId) || seen.has(entryId)) throw new Error('Invalid resource export')
    seen.add(entryId)
    // Older and current automation importers report names when present. Bind those
    // labels back to the selected IDs and refuse ambiguous names before any write.
    const labels = key === 'automations' && typeof entry.name === 'string' ? [entryId, entry.name] : [entryId]
    for (const label of labels) {
      if (resultIds.has(label) && resultIds.get(label) !== entryId) throw new Error('Invalid resource export')
      resultIds.set(label, entryId)
    }
  }
  const bundle = { version: 1, exportedAt: exported.bundle.exportedAt, resources: { [key]: resources[key] } }
  try { if (!validateResourceBundle(bundle).valid) throw new Error() } catch { throw new Error('Invalid resource export') }
  return { bundle, resultIds, warnings: exported.warnings.length ? ['Some resources could not be exported or were adjusted.'] : [] }
}

export function projectImportResult(value: unknown, key: 'sources' | 'skills' | 'automations', resultIds: Map<string, string>): ResourceImportResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid import result')
  const output = {} as ResourceImportResult
  const expected = new Set(resultIds.values())
  let reported = 0
  for (const bucketName of ['sources', 'skills', 'automations'] as const) {
    const bucket = (value as Record<string, any>)[bucketName]
    if (!bucket || !Array.isArray(bucket.imported) || !Array.isArray(bucket.skipped) || !Array.isArray(bucket.failed) || !Array.isArray(bucket.warnings)) throw new Error('Invalid import result')
    const seen = new Set<string>()
    const check = (entryId: unknown) => {
      const normalized = typeof entryId === 'string' ? resultIds.get(entryId) : undefined
      if (!normalized || bucketName !== key || seen.has(normalized)) throw new Error('Invalid import result')
      seen.add(normalized)
      return normalized
    }
    output[bucketName] = {
      imported: bucket.imported.map(check), skipped: bucket.skipped.map(check),
      failed: bucket.failed.map((entry: any) => ({ id: check(entry?.id), error: 'Import failed' })),
      warnings: bucket.warnings.length ? ['Some resources reported warnings.'] : [],
    }
    if (bucketName === key) reported = seen.size
  }
  if (reported !== expected.size) throw new Error('Invalid import result')
  return output
}

/** Fixed same-server discovery also protects against old name-before-ID lookups. */
export async function requireDiscoveredWorkspace(client: RemoteClientLike, id: string): Promise<{ id: string; name: string }> {
  let response: unknown
  try { response = await client.invoke(RPC_CHANNELS.server.GET_WORKSPACES) } catch { throw new Error('Unable to discover workspaces') }
  if (!Array.isArray(response)) throw new Error('Invalid workspace discovery response')
  const entries = response.filter((item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object')
  const matches = entries.filter(item => item.id === id)
  if (matches.length !== 1 || matches[0]!.remoteServer || typeof matches[0]!.name !== 'string' || (matches[0]!.name as string).length > 200 || entries.some(item => item.id !== id && typeof item.name === 'string' && item.name.toLowerCase() === id.toLowerCase())) throw new Error('Unknown workspace')
  return { id, name: matches[0]!.name as string }
}

export async function importGeneratedResources(client: RemoteClientLike, targetId: string, bundle: unknown, mode: 'skip' | 'overwrite', remote: boolean, checkCurrent: () => Promise<void>): Promise<unknown> {
  const args = [targetId, bundle, mode]
  if (!remote || Buffer.byteLength(JSON.stringify(bundle)) < CHUNKED_TRANSFER_THRESHOLD) {
    await checkCurrent()
    return await client.invoke(RPC_CHANNELS.resources.IMPORT, ...args)
  }
  const prepared = prepareChunkedPayload(bundle)
  let unsupported = false
  const safeClient = { invoke: async (channel: string, ...params: unknown[]) => {
    try { return await client.invoke(channel, ...params) } catch (error) {
      if (channel === RPC_CHANNELS.transfer.START && error instanceof Error && (
        error.message === `Channel ${RPC_CHANNELS.resources.IMPORT} does not support chunked transfer` ||
        ((error as Error & { code?: unknown }).code === 'CHANNEL_NOT_FOUND' && error.message === `No handler for: ${RPC_CHANNELS.transfer.START}`)
      )) unsupported = true
      throw new Error('Remote transfer failed')
    }
  } } as WsRpcClient
  try { return await invokeChunked(safeClient, RPC_CHANNELS.resources.IMPORT, args, 1, undefined, prepared, checkCurrent) }
  catch (error) {
    // Old servers reject START before importing. Include the RPC envelope and reserve
    // additional room rather than assuming the serialized bundle is the whole message.
    if (unsupported) {
      const advertised = client.getConnectionState?.()?.maxMessageBytes
      const limit = advertised === undefined ? DEFAULT_MAX_MESSAGE_BYTES
        : Number.isSafeInteger(advertised) && advertised > 0 ? Math.min(advertised, NODE_WS_MAX_MESSAGE_BYTES) : 0
      const envelopeBytes = Buffer.byteLength(JSON.stringify({ id: '00000000-0000-0000-0000-000000000000', type: 'request', channel: RPC_CHANNELS.resources.IMPORT, args: [targetId, null, mode] }))
      if (prepared.bytes.length + envelopeBytes + 64 * 1024 <= limit) {
        await checkCurrent()
        return await client.invoke(RPC_CHANNELS.resources.IMPORT, ...args)
      }
    }
    throw error
  }
}

/** The renderer supplies selection only. Both export and import run on the owning servers. */
export async function transferResourceToWorkspace(
  deps: ResourceTransferDeps, event: IpcEventLike, sourceArg: unknown, targetArg: unknown,
  typeArg: unknown, idsArg: unknown, modeArg: unknown, ...extra: unknown[]
): Promise<{ result: ResourceImportResult; warnings: string[] } | null> {
  const { sourceId, targetId, key, ids, mode } = validateTransferSelection(sourceArg, targetArg, typeArg, idsArg, modeArg, extra)
  if (deps.getSourceWorkspaceId(event) !== sourceId) throw new Error('Source workspace is not active')
  const authority = await deps.attachedWorkspace(event)
  if (!authority || authority.workspaceId !== sourceId) throw new Error('Source workspace is not active')
  const registration = deps.registrationVersion()
  if (!registration) throw new Error('Workspace registration unavailable')
  const workspaces = deps.getWorkspaces()
  if (deps.registrationVersion() !== registration) throw new Error('Workspace changed during transfer')
  const sources = workspaces.filter(w => w.id === sourceId)
  const targets = workspaces.filter(w => w.id === targetId)
  if (sources.length !== 1 || targets.length !== 1) throw new Error('Unknown workspace')
  const foundSource = sources[0]
  const foundTarget = targets[0]
  if (!foundSource || !foundTarget || foundSource.id === foundTarget.id) throw new Error('Unknown workspace')
  const source = { ...foundSource, remoteServer: foundSource.remoteServer ? { ...foundSource.remoteServer } : null }
  const target = { ...foundTarget, remoteServer: foundTarget.remoteServer ? { ...foundTarget.remoteServer } : null }
  // Validate stored values before connecting; never surface rejected URL or token values.
  const sourceRemote = source.remoteServer ? validateRemoteWorkspaceConfig(source.remoteServer) : null
  const targetRemote = target.remoteServer ? validateRemoteWorkspaceConfig(target.remoteServer) : null
  if (sourceRemote && targetRemote && sourceRemote.url === targetRemote.url && sourceRemote.remoteWorkspaceId === targetRemote.remoteWorkspaceId) throw new Error('Source and target are the same workspace')
  // The native dialog yields control: do not use a destination that changed while it was open.
  const same = (original: RemoteWorkspaceLike, remote: typeof sourceRemote) => {
    const matches = deps.getWorkspaces().filter(w => w.id === original.id)
    const now = matches[0]
    if (matches.length !== 1 || !now || now.rootPath !== original.rootPath || !!now.remoteServer !== !!remote) return false
    if (!remote) return true
    try {
      const cfg = validateRemoteWorkspaceConfig(now.remoteServer)
      return normalizeRemoteWorkspaceUrl(cfg.url) === remote.url && cfg.token === remote.token && cfg.remoteWorkspaceId === remote.remoteWorkspaceId
    } catch { return false }
  }
  const assertCurrent = async () => {
    if (deps.registrationVersion() !== registration || deps.getSourceWorkspaceId(event) !== sourceId || !same(source, sourceRemote) || !same(target, targetRemote)) throw new Error('Workspace changed during transfer')
    const current = await deps.attachedWorkspace(event)
    if (!current || current.hostId !== authority.hostId || current.revision !== authority.revision || current.workspaceId !== sourceId || deps.registrationVersion() !== registration) throw new Error('Workspace changed during transfer')
  }
  await assertCurrent()
  if (targetRemote && mode === 'overwrite' && !(await deps.confirmOverwrite(event, target))) return null
  await assertCurrent()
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
    await assertCurrent()
    if (sourceRemote) await requireDiscoveredWorkspace(sourceClient, sourceRemote.remoteWorkspaceId)
    await assertCurrent()
    exported = await sourceClient.invoke(RPC_CHANNELS.resources.EXPORT, sourceRemote?.remoteWorkspaceId ?? source.id, { [key]: ids })
  } catch { throw new Error('Unable to export resources') } finally { sourceClient.destroy() }
  const safeExport = validateResourceExport(exported, key, ids)
  // Recheck after export too, so it cannot authorize a changed destination.
  await assertCurrent()
  const targetClient = await connect(target, targetRemote)
  try {
    const beforeWrite = async () => {
      await assertCurrent()
      if (targetRemote) await requireDiscoveredWorkspace(targetClient, targetRemote.remoteWorkspaceId)
      await assertCurrent()
    }
    await beforeWrite()
    const result = await importGeneratedResources(targetClient, targetRemote?.remoteWorkspaceId ?? target.id, safeExport.bundle, mode, !!targetRemote, beforeWrite)
    return { result: projectImportResult(result, key, safeExport.resultIds), warnings: safeExport.warnings }
  } catch { throw new Error('Resource import could not be confirmed; changes may have been applied') } finally { targetClient.destroy() }
}
