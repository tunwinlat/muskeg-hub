/**
 * Typed, validated main-process operations the renderer may ask for against remote servers.
 *
 * These replace the old `server:invokeOnServer` IPC, which let renderer JS name any URL, token
 * and RPC channel and have the main process call it (a way around the renderer transport's
 * channel allowlist). Each operation here:
 *
 *  - checks the IPC sender first (a top-level frame of an app-created main window showing one of
 *    the app's own pages; see `renderer-transport/sender-validation.ts`),
 *  - validates its arguments in main (shape, lengths, URL scheme, no unknown fields),
 *  - and invokes exactly one fixed RPC channel. The channel is never an argument.
 *
 * `importResourceToWorkspace` resolves the remote URL and token from saved workspace config by
 * workspace id, so the renderer never supplies credentials for a saved workspace.
 * `copyServerToken` puts the local server's token on the clipboard from main, so the token never
 * has to cross into renderer JS.
 */

import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { validateRendererSender, type SenderCheck } from '../renderer-transport/sender-validation'
import type { IpcEventLike } from '../renderer-transport/types'
import type { TrustedIpc } from '../trusted-ipc'
import {
  MAX_TOKEN_LENGTH,
  MAX_URL_LENGTH,
  RemoteOpError,
  requireString,
  validateRemoteUrl,
  validateToken,
} from './remote-validation'

// Kept importable from here: the validators live in remote-validation.ts so the
// `remote:testConnection` handler can share them without importing this module.
export { MAX_TOKEN_LENGTH, MAX_URL_LENGTH, RemoteOpError, validateRemoteUrl, validateToken }

// IPC channel names (renderer -> main)
export const REMOTE_OPS_IPC = {
  CREATE_REMOTE_WORKSPACE: 'server:createRemoteWorkspace',
  IMPORT_RESOURCE_TO_WORKSPACE: 'server:importResourceToWorkspace',
  COPY_SERVER_TOKEN: 'server:copyServerToken',
} as const

/** The only RPC channels these operations ever call on a remote server. */
export const CREATE_WORKSPACE_RPC_CHANNEL = RPC_CHANNELS.server.CREATE_WORKSPACE
export const IMPORT_RESOURCES_RPC_CHANNEL = RPC_CHANNELS.resources.IMPORT

export const MAX_WORKSPACE_NAME_LENGTH = 200
export const MAX_WORKSPACE_ID_LENGTH = 256
/** Same cap the server applies to an exported bundle (`MAX_BUNDLE_SIZE_BYTES`). */
export const MAX_IMPORT_BUNDLE_BYTES = 100 * 1024 * 1024

const IMPORT_MODES = new Set(['skip', 'overwrite'])

export interface RemoteClientLike {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  destroy(): void
}

export interface RemoteWorkspaceLike {
  id: string
  remoteServer?: { url: string; token: string; remoteWorkspaceId: string } | null
}

export interface RemoteServerOpsDeps {
  connectToRemote(url: string, token: string): Promise<{ client: RemoteClientLike | null; error: string | null }>
  /** Saved workspaces from config. */
  getWorkspaces(): RemoteWorkspaceLike[]
  /** The local server's running token, or null if there is none. */
  getLocalServerToken(): string | null
  writeClipboardText(text: string): void
  /** Throws or returns a failed check when the event isn't from a trusted renderer. */
  checkSender(event: IpcEventLike): SenderCheck
}

function assertSender(deps: RemoteServerOpsDeps, event: IpcEventLike): void {
  const check = deps.checkSender(event)
  if (!check.ok) throw new RemoteOpError(`Untrusted sender: ${check.reason}`)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export interface CreateRemoteWorkspaceParams {
  url: string
  token: string
  name: string
}

export function validateCreateRemoteWorkspaceParams(params: unknown): CreateRemoteWorkspaceParams {
  if (!isPlainObject(params)) throw new RemoteOpError('params must be an object')
  const allowed = new Set(['url', 'token', 'name'])
  for (const key of Object.keys(params)) {
    if (!allowed.has(key)) throw new RemoteOpError(`Unexpected field: ${key}`)
  }
  const url = validateRemoteUrl(params.url)
  const token = validateToken(params.token)
  const name = requireString(params.name, 'name', MAX_WORKSPACE_NAME_LENGTH)
  if (name.trim() === '') throw new RemoteOpError('name is required')
  return { url, token, name }
}

/** Shallow shape check; the receiving server validates the bundle's contents. */
function validateResourceBundle(bundle: unknown): Record<string, unknown> {
  if (!isPlainObject(bundle)) throw new RemoteOpError('bundle must be an object')
  if (bundle.version !== 1) throw new RemoteOpError('bundle version is not supported')
  if (!isPlainObject(bundle.resources)) throw new RemoteOpError('bundle has no resources')
  let size: number
  try {
    size = Buffer.byteLength(JSON.stringify(bundle))
  } catch {
    throw new RemoteOpError('bundle is not serializable')
  }
  if (size > MAX_IMPORT_BUNDLE_BYTES) throw new RemoteOpError('bundle is too large')
  return bundle
}

async function invokeFixedChannel(
  deps: RemoteServerOpsDeps,
  url: string,
  token: string,
  channel: string,
  ...args: unknown[]
): Promise<unknown> {
  const { client, error } = await deps.connectToRemote(url, token)
  if (!client) throw new Error(error ?? 'Connection failed')
  try {
    return await client.invoke(channel, ...args)
  } finally {
    client.destroy()
  }
}

/** Create a workspace on a remote server the user just typed a URL and token for. */
export async function createRemoteWorkspace(
  deps: RemoteServerOpsDeps,
  event: IpcEventLike,
  params: unknown,
): Promise<{ id: string; name: string }> {
  assertSender(deps, event)
  const { url, token, name } = validateCreateRemoteWorkspaceParams(params)
  return (await invokeFixedChannel(deps, url, token, CREATE_WORKSPACE_RPC_CHANNEL, name)) as { id: string; name: string }
}

/** Import a resource bundle into a saved remote workspace; URL and token come from config. */
export async function importResourceToWorkspace(
  deps: RemoteServerOpsDeps,
  event: IpcEventLike,
  targetWorkspaceId: unknown,
  bundle: unknown,
  mode: unknown,
  ...extra: unknown[]
): Promise<unknown> {
  assertSender(deps, event)
  if (extra.length > 0) throw new RemoteOpError('Unexpected extra arguments')
  const id = requireString(targetWorkspaceId, 'targetWorkspaceId', MAX_WORKSPACE_ID_LENGTH)
  const validBundle = validateResourceBundle(bundle)
  if (typeof mode !== 'string' || !IMPORT_MODES.has(mode)) throw new RemoteOpError('mode must be "skip" or "overwrite"')

  // Exact id match only: no lookup by display name
  const workspace = deps.getWorkspaces().find((w) => w.id === id)
  if (!workspace) throw new RemoteOpError('Unknown workspace')
  const remote = workspace.remoteServer
  if (!remote || typeof remote.url !== 'string' || typeof remote.token !== 'string' || !remote.token) {
    throw new RemoteOpError('Workspace is not a remote workspace')
  }
  // Re-validate what's stored: config is user-editable on disk
  const url = validateRemoteUrl(remote.url)
  const remoteWorkspaceId = requireString(remote.remoteWorkspaceId, 'remoteWorkspaceId', MAX_WORKSPACE_ID_LENGTH)

  return invokeFixedChannel(deps, url, remote.token, IMPORT_RESOURCES_RPC_CHANNEL, remoteWorkspaceId, validBundle, mode)
}

/** Copy the local server token to the clipboard from main. False when there is no token. */
export function copyServerToken(deps: RemoteServerOpsDeps, event: IpcEventLike): boolean {
  assertSender(deps, event)
  const token = deps.getLocalServerToken()
  if (!token) return false
  deps.writeClipboardText(token)
  return true
}

export function registerRemoteServerOps(ipc: TrustedIpc, deps: RemoteServerOpsDeps): void {
  // The wrapper refuses a bad sender first; each operation checks again through `deps.checkSender`
  ipc.handle(REMOTE_OPS_IPC.CREATE_REMOTE_WORKSPACE, 'main-window', (event, params: unknown) =>
    createRemoteWorkspace(deps, event, params))
  ipc.handle(REMOTE_OPS_IPC.IMPORT_RESOURCE_TO_WORKSPACE, 'main-window', (event, ...args: unknown[]) =>
    importResourceToWorkspace(deps, event, args[0], args[1], args[2], ...args.slice(3)))
  ipc.handle(REMOTE_OPS_IPC.COPY_SERVER_TOKEN, 'main-window', (event) => copyServerToken(deps, event))
}

/** Sender check for these handlers: only a main app window (not Crafty) showing an app page. */
export function createSenderCheck(
  isMainWindowWebContents: (webContentsId: number) => boolean,
  isAppUrl: (url: string) => boolean,
): (event: IpcEventLike) => SenderCheck {
  return (event) => validateRendererSender(event, isMainWindowWebContents, isAppUrl)
}
