import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  mergeServerConfigForSave,
  toPublicServerConfig,
  type ServerConfig,
} from '@craft-agent/shared/config/server-config'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { validateRendererSender } from '../renderer-transport/sender-validation'
import type { TrustedIpc } from '../trusted-ipc'

type ServerSettings = Omit<ServerConfig, 'token'>

export type ServerSettingsConfirmation =
  | { kind: 'exposure'; port: number; network: boolean; tlsConfigured: boolean }
  | { kind: 'rotate-token' }

interface ServerSettingsDeps {
  getConfig(): ServerConfig
  setConfig(config: ServerConfig): void
  getWindow(webContentsId: number): BrowserWindow | null
  isAppUrl(url: string): boolean
  showConfirmation(owner: BrowserWindow, confirmation: ServerSettingsConfirmation): Promise<number>
  hostOverride?: string
  portOverride?: number
}

function parseSettings(value: unknown): ServerSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid server config')
  const { enabled, port, tlsCertPath, tlsKeyPath } = value as Record<string, unknown>
  if (typeof enabled !== 'boolean') throw new Error('Invalid server mode')
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('Port must be between 1024 and 65535')
  }
  if ((tlsCertPath !== undefined && typeof tlsCertPath !== 'string')
    || (tlsKeyPath !== undefined && typeof tlsKeyPath !== 'string')) {
    throw new Error('Invalid TLS file path')
  }
  return { enabled, port, tlsCertPath: tlsCertPath || undefined, tlsKeyPath: tlsKeyPath || undefined }
}

function sameSettings(left: ServerSettings, right: ServerSettings): boolean {
  return left.enabled === right.enabled
    && left.port === right.port
    && (left.tlsCertPath || undefined) === (right.tlsCertPath || undefined)
    && (left.tlsKeyPath || undefined) === (right.tlsKeyPath || undefined)
}

function validateTlsFiles(config: ServerSettings): void {
  if (!!config.tlsCertPath !== !!config.tlsKeyPath) throw new Error('TLS requires a certificate and private key')
  if (config.tlsCertPath && !existsSync(config.tlsCertPath)) throw new Error('Certificate file not found')
  if (config.tlsKeyPath && !existsSync(config.tlsKeyPath)) throw new Error('Private key file not found')
}

export function registerServerSettingsIpc(ipc: TrustedIpc, deps: ServerSettingsDeps): void {
  let confirmationPending = false

  async function confirmAndPersist(
    event: IpcMainInvokeEvent,
    before: ServerConfig,
    confirmation: ServerSettingsConfirmation,
    persist: () => void,
  ): Promise<boolean> {
    const sender = event.sender
    const owner = deps.getWindow(sender.id)
    if (!owner || owner.isDestroyed()) return false
    let documentChanged = false
    const invalidate = () => { documentChanged = true }
    const onNavigation = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (details.isMainFrame && !details.isSameDocument) invalidate()
    }
    sender.on('did-start-navigation', onNavigation)
    sender.on('render-process-gone', invalidate)
    confirmationPending = true
    try {
      const response = await deps.showConfirmation(owner, confirmation)
      if (response !== 1 || documentChanged || owner.isDestroyed()) return false
      if (!validateRendererSender(event, (id) => deps.getWindow(id) === owner, deps.isAppUrl).ok) return false
      const current = deps.getConfig()
      if (!sameSettings(current, before) || current.token !== before.token) {
        throw new Error('Server settings changed. Reload Settings and try again.')
      }
      persist()
      return true
    } finally {
      confirmationPending = false
      if (!sender.isDestroyed()) {
        sender.removeListener('did-start-navigation', onNavigation)
        sender.removeListener('render-process-gone', invalidate)
      }
    }
  }

  ipc.handle('server:setConfig', 'main-window', async (event, input: unknown, expected: unknown) => {
    if (confirmationPending) throw new Error('A server settings confirmation is pending')
    const before = deps.getConfig()
    // Compare the displayed snapshot as-is so the user can replace a legacy port
    // that the current save validator would refuse for the new settings.
    if (!expected || typeof expected !== 'object' || !sameSettings(before, expected as ServerSettings)) {
      throw new Error('Server settings changed. Reload Settings and try again.')
    }
    const next = mergeServerConfigForSave(parseSettings(input), before)
    validateTlsFiles(next)

    const network = !['127.0.0.1', 'localhost', '::1'].includes(deps.hostOverride ?? '0.0.0.0')
    const changedPort = deps.portOverride === undefined && before.port !== next.port
    const changedTls = before.tlsCertPath !== next.tlsCertPath || before.tlsKeyPath !== next.tlsKeyPath
    if (next.enabled && (!before.enabled || (network && (changedPort || changedTls)))) {
      const approved = await confirmAndPersist(event, before, {
        kind: 'exposure',
        port: deps.portOverride ?? next.port,
        network,
        tlsConfigured: !!next.tlsCertPath,
      }, () => {
        validateTlsFiles(next)
        deps.setConfig(next)
      })
      if (!approved) return null
    } else if (!sameSettings(next, before) || (next.enabled && !next.token)) {
      deps.setConfig(next)
    }
    return toPublicServerConfig(next)
  })

  ipc.handle('server:regenerateToken', 'main-window', async (event) => {
    if (confirmationPending) throw new Error('A server settings confirmation is pending')
    const before = deps.getConfig()
    if (!before.enabled) throw new Error('Enable server mode before regenerating its token')
    return confirmAndPersist(event, before, { kind: 'rotate-token' }, () => {
      deps.setConfig({ ...before, token: randomUUID() })
    })
  })
}
