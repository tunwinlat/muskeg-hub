import { describe, expect, it, mock } from 'bun:test'
import { DEFAULT_SERVER_CONFIG, type ServerConfig } from '@craft-agent/shared/config/server-config'
import type { BrowserWindow } from 'electron'
import { MAIN_WINDOW_ID, trustedIpcHarness } from '../../__tests__/trusted-ipc-fakes'
import { eventFrom, FakeWebContents, isTestAppUrl } from '../../renderer-transport/__tests__/fakes'
import { UNTRUSTED_IPC_SENDER } from '../../trusted-ipc'
import { registerServerSettingsIpc, type ServerSettingsConfirmation } from '../server-settings'

const savedToken = 'synthetic-running-token'
const off = { ...DEFAULT_SERVER_CONFIG }
const on = { ...off, enabled: true }
const SAVE = 'server:setConfig'
const ROTATE = 'server:regenerateToken'

function harness(config: ServerConfig = off, override?: { hostOverride?: string; portOverride?: number }) {
  let current = { ...config }
  const { fake, ipc } = trustedIpcHarness()
  const sender = new FakeWebContents(MAIN_WINDOW_ID)
  const event = eventFrom(sender)
  const owner = { isDestroyed: () => sender.destroyedFlag } as BrowserWindow
  const confirm = mock((_owner: BrowserWindow, _confirmation: ServerSettingsConfirmation) => Promise.resolve(0))
  const setConfig = mock((next: ServerConfig) => { current = next })
  registerServerSettingsIpc(ipc, {
    getConfig: () => ({ ...current }),
    setConfig,
    showConfirmation: confirm,
    getWindow: (id) => id === MAIN_WINDOW_ID ? owner : null,
    isAppUrl: isTestAppUrl,
    ...override,
  })
  return {
    owner,
    sender,
    confirm,
    setConfig,
    current: () => current,
    changeSavedConfig: (next: ServerConfig) => { current = next },
    save: (input: unknown, expected: unknown = config) => fake.invoke(SAVE, event, input, expected) as Promise<unknown>,
    rotate: () => fake.invoke(ROTATE, event) as Promise<unknown>,
    invokeFromChild: (channel: string) => fake.invoke(channel, eventFrom(new FakeWebContents(MAIN_WINDOW_ID), { subFrame: true }), on, off),
  }
}

describe('server settings through trusted IPC', () => {
  it('refuses senders inside an app iframe before showing a dialog or writing', () => {
    const h = harness()
    for (const channel of [SAVE, ROTATE]) {
      expect(() => h.invokeFromChild(channel)).toThrow(UNTRUSTED_IPC_SENDER)
    }
    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.setConfig).not.toHaveBeenCalled()
  })

  it('preserves the complete saved snapshot when native enable confirmation is cancelled', async () => {
    const initial = { ...off, token: savedToken }
    const h = harness(initial)
    expect(await h.save({ ...on, port: 9123 })).toBeNull()
    expect(h.confirm.mock.calls[0]).toEqual([h.owner, { kind: 'exposure', port: 9123, network: true, tlsConfigured: false }])
    expect(h.setConfig).not.toHaveBeenCalled()
    expect(h.current()).toEqual(initial)
  })

  it('allows a confirmed save, ignores submitted token material and returns only public settings', async () => {
    const h = harness({ ...off, token: savedToken })
    h.confirm.mockResolvedValue(1)
    expect(await h.save({ ...on, token: 'synthetic-untrusted-value' })).toEqual({ ...on, hasToken: true })
    expect(h.current()).toEqual({ ...on, token: savedToken })
    expect(h.setConfig).toHaveBeenCalledTimes(1)
  })

  it('confirms a new network port, and honors existing host and port overrides', async () => {
    const network = harness(on)
    expect(await network.save({ ...on, port: 9123 })).toBeNull()
    expect(network.setConfig).not.toHaveBeenCalled()

    const overriddenPort = harness(on, { portOverride: 9234 })
    await overriddenPort.save({ ...on, port: 9123 })
    expect(overriddenPort.confirm).not.toHaveBeenCalled()

    const loopback = harness(off, { hostOverride: '127.0.0.1', portOverride: 9234 })
    expect(await loopback.save({ ...on, port: 9123 })).toBeNull()
    expect(loopback.confirm.mock.calls[0]?.[1]).toEqual({ kind: 'exposure', port: 9234, network: false, tlsConfigured: false })
  })

  it('confirms removing TLS from the network listener before saving', async () => {
    const secured = { ...on, token: savedToken, tlsCertPath: '/fixture/cert.pem', tlsKeyPath: '/fixture/key.pem' }
    const h = harness(secured)
    expect(await h.save(on)).toBeNull()
    expect(h.confirm.mock.calls[0]?.[1]).toEqual({ kind: 'exposure', port: on.port, network: true, tlsConfigured: false })
    expect(h.setConfig).not.toHaveBeenCalled()
    expect(h.current()).toEqual(secured)
  })

  it('refuses malformed input and stale forms before prompting', async () => {
    const h = harness()
    await expect(h.save({ ...on, enabled: 'false' })).rejects.toThrow('Invalid server mode')
    await expect(h.save({ ...on, port: 65536 })).rejects.toThrow('Port must be between')
    await expect(h.save({ ...on, tlsKeyPath: {} })).rejects.toThrow('Invalid TLS file path')
    await expect(h.save({ ...on, tlsCertPath: '/fixture/cert.pem' })).rejects.toThrow('TLS requires')
    await expect(h.save(on, { ...off, port: 9123 })).rejects.toThrow('Server settings changed')
    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.setConfig).not.toHaveBeenCalled()
  })

  it('disallows concurrent mutations and invalidates approval if the saved snapshot has changed', async () => {
    const h = harness({ ...on, token: savedToken })
    const answer = Promise.withResolvers<number>()
    h.confirm.mockReturnValueOnce(answer.promise)
    const pending = h.save({ ...on, port: 9123 })
    await expect(h.rotate()).rejects.toThrow('confirmation is pending')
    await expect(h.save(off)).rejects.toThrow('confirmation is pending')
    const externallySaved = { ...on, port: 9523, token: savedToken }
    h.changeSavedConfig(externallySaved)
    answer.resolve(1)
    await expect(pending).rejects.toThrow('Server settings changed')
    expect(h.setConfig).not.toHaveBeenCalled()
    expect(h.current()).toEqual(externallySaved)
  })

  it('discards approval when the owning document navigates during confirmation', async () => {
    const h = harness()
    const answer = Promise.withResolvers<number>()
    h.confirm.mockReturnValueOnce(answer.promise)
    const pending = h.save(on)
    h.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    answer.resolve(1)
    expect(await pending).toBeNull()
    expect(h.setConfig).not.toHaveBeenCalled()
    expect(h.sender.listenerCount('did-start-navigation')).toBe(0)
    expect(h.sender.listenerCount('render-process-gone')).toBe(0)
  })

  it('rotates the saved token only after confirmation and returns only a boolean', async () => {
    const h = harness({ ...on, token: savedToken })
    expect(await h.rotate()).toBe(false)
    expect(h.current().token).toBe(savedToken)
    expect(h.setConfig).not.toHaveBeenCalled()
    h.confirm.mockResolvedValue(1)
    expect(await h.rotate()).toBe(true)
    expect(h.confirm.mock.calls[1]?.[1]).toEqual({ kind: 'rotate-token' })
    expect(h.current().token).toMatch(/^[0-9a-f-]{36}$/)
    expect(h.current().token).not.toBe(savedToken)
    expect(h.current()).toMatchObject(on)
    expect(h.setConfig).toHaveBeenCalledTimes(1)
  })
})
