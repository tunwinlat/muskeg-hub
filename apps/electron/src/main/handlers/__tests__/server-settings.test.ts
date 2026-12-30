import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SERVER_CONFIG, type ServerConfig } from '@craft-agent/shared/config/server-config'
import type { BrowserWindow } from 'electron'
import { MAIN_WINDOW_ID, trustedIpcHarness } from '../../__tests__/trusted-ipc-fakes'
import { resolveEmbeddedServerTls } from '../../embedded-server-tls'
import { eventFrom, FakeWebContents, isTestAppUrl } from '../../renderer-transport/__tests__/fakes'
import { UNTRUSTED_IPC_SENDER } from '../../trusted-ipc'
import { registerServerSettingsIpc, type ServerSettingsConfirmation } from '../server-settings'

const savedToken = 'synthetic-running-token'
const off = { ...DEFAULT_SERVER_CONFIG }
const on = { ...off, enabled: true }
const SAVE = 'server:setConfig'
const ROTATE = 'server:regenerateToken'

const opensslAvailable = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0
let tlsDir: string

function tlsFiles(stem: string) {
  return { tlsCertPath: join(tlsDir, `${stem}.crt`), tlsKeyPath: join(tlsDir, `${stem}.key`) }
}

beforeAll(() => {
  tlsDir = mkdtempSync(join(tmpdir(), 'embedded-server-tls-'))
  const malformed = tlsFiles('malformed')
  writeFileSync(malformed.tlsCertPath, 'synthetic invalid certificate')
  writeFileSync(malformed.tlsKeyPath, 'synthetic invalid key')
  if (opensslAvailable) {
    for (const stem of ['original', 'other', 'changed-during-dialog']) {
      const { tlsCertPath, tlsKeyPath } = tlsFiles(stem)
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
        '-keyout', tlsKeyPath, '-out', tlsCertPath, '-days', '1', '-subj', '/CN=embedded-test.invalid',
      ], { stdio: 'pipe' })
    }
  }
})

afterAll(() => rmSync(tlsDir, { recursive: true, force: true }))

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

  it('refuses malformed and unreadable TLS pairs before any prompt or save', async () => {
    const h = harness()
    const malformed = tlsFiles('malformed')
    await expect(h.save({ ...on, ...malformed })).rejects.toThrow('secure context')
    await expect(h.save({ ...on, ...malformed, tlsKeyPath: tlsDir })).rejects.toThrow('Could not read the TLS private key file')
    await expect(h.save({ ...on, ...tlsFiles('missing') })).rejects.toThrow('Could not read the TLS certificate file')
    expect(h.confirm).not.toHaveBeenCalled()
    expect(h.setConfig).not.toHaveBeenCalled()
  })

  it.skipIf(!opensslAvailable)('cancels even with a validated TLS pair and leaves the saved settings intact', async () => {
    const initial = { ...off, token: savedToken }
    const h = harness(initial)
    expect(await h.save({ ...on, ...tlsFiles('original') })).toBeNull()
    expect(h.confirm.mock.calls[0]?.[1]).toEqual({ kind: 'exposure', port: on.port, network: true, tlsConfigured: true })
    expect(h.setConfig).not.toHaveBeenCalled()
    expect(h.current()).toEqual(initial)
  })

  it.skipIf(!opensslAvailable)('revalidates the TLS pair after approval and before persisting', async () => {
    const h = harness()
    const { tlsCertPath, tlsKeyPath } = tlsFiles('changed-during-dialog')
    h.confirm.mockImplementationOnce(async () => {
      writeFileSync(tlsCertPath, 'synthetic invalid replacement')
      return 1
    })
    await expect(h.save({ ...on, tlsCertPath, tlsKeyPath })).rejects.toThrow('secure context')
    expect(h.confirm.mock.calls[0]?.[1]).toEqual({ kind: 'exposure', port: on.port, network: true, tlsConfigured: true })
    expect(h.setConfig).not.toHaveBeenCalled()
  })

  it.skipIf(!opensslAvailable)('saves a valid TLS pair after confirmation', async () => {
    const h = harness({ ...off, token: savedToken })
    const paths = tlsFiles('original')
    h.confirm.mockResolvedValueOnce(1)
    expect(await h.save({ ...on, ...paths })).toEqual({ ...on, ...paths, hasToken: true })
    expect(h.current()).toEqual({ ...on, ...paths, token: savedToken })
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

describe('embedded startup TLS before binding', () => {
  it('allows deliberate cleartext and the private transport when TLS is unconfigured', () => {
    expect(resolveEmbeddedServerTls('0.0.0.0', {})).toEqual({ host: '0.0.0.0', tls: undefined })
    expect(resolveEmbeddedServerTls('127.0.0.1')).toEqual({ host: '127.0.0.1', tls: undefined })
  })

  it('refuses a network bind for malformed, unreadable or partial TLS settings', () => {
    for (const host of ['0.0.0.0', '::', '192.0.2.40', 'server.example.test']) {
      for (const tls of [tlsFiles('malformed'), tlsFiles('missing'), { tlsKeyPath: tlsFiles('malformed').tlsKeyPath }]) {
        expect(() => resolveEmbeddedServerTls(host, tls)).toThrow('Cannot start the network server with the configured TLS pair')
      }
    }
  })

  it('falls back to literal loopback addresses when a configured pair is unusable there', () => {
    const malformed = tlsFiles('malformed')
    for (const [requested, host] of [['localhost', '127.0.0.1'], ['127.0.0.2', '127.0.0.2'], ['::1', '::1']]) {
      expect(resolveEmbeddedServerTls(requested, malformed)).toEqual({ host, loopbackTlsFailure: expect.stringContaining('secure context') })
    }
  })

  it.skipIf(!opensslAvailable)('retains the network bind with the validated bytes and rejects mismatched keys', () => {
    const valid = resolveEmbeddedServerTls('192.0.2.40', tlsFiles('original'))
    expect(valid.host).toBe('192.0.2.40')
    expect(valid.tls?.cert.byteLength).toBeGreaterThan(0)
    expect(valid.tls?.key.byteLength).toBeGreaterThan(0)
    expect(valid.loopbackTlsFailure).toBeUndefined()
    expect(() => resolveEmbeddedServerTls('192.0.2.40', {
      ...tlsFiles('original'), tlsKeyPath: tlsFiles('other').tlsKeyPath,
    })).toThrow('secure context')
  })

  it.skipIf(!opensslAvailable)('uses the first certificate to check the key and preserves the full PEM chain', () => {
    const original = tlsFiles('original')
    const pemChain = Buffer.concat([
      readFileSync(original.tlsCertPath),
      readFileSync(tlsFiles('other').tlsCertPath),
    ])
    const tlsCertPath = tlsFiles('chain').tlsCertPath
    writeFileSync(tlsCertPath, pemChain)
    const { tls } = resolveEmbeddedServerTls('192.0.2.40', { ...original, tlsCertPath })
    expect(tls?.cert).toEqual(pemChain)
  })
})
