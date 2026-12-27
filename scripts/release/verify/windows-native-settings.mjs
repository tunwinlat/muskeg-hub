import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

async function until(label, operation) {
  const deadline = Date.now() + 30000
  do {
    const result = await operation()
    if (result) return result
    await sleep(250)
  } while (Date.now() < deadline)
  throw new Error(`Timed out: ${label}`)
}

async function verifyForeignClient(config, mode) {
  // Authenticate to the actual embedded server. This socket has no renderer
  // ownership stamp and the disposable host has no management-workspace setting.
  const ws = new WebSocket('ws://127.0.0.1:9338')
  try {
    await until('foreign client connected', () => ws.readyState === WebSocket.OPEN)
    function exchange(payload) {
      return new Promise((resolve, reject) => {
        const id = crypto.randomUUID()
        const timer = setTimeout(() => {
          ws.removeEventListener('message', receive)
          reject(new Error('Foreign client RPC timed out'))
        }, 5000)
        function receive(event) {
          const reply = JSON.parse(event.data)
          if (reply.id !== id) return
          clearTimeout(timer)
          ws.removeEventListener('message', receive)
          resolve(reply)
        }
        ws.addEventListener('message', receive)
        ws.send(JSON.stringify({ id, ...payload }))
      })
    }
    const handshake = await exchange({
      type: 'handshake', protocolVersion: '1.0', workspaceId: config.activeWorkspaceId,
      token: config.serverConfig.token,
    })
    assert.equal(handshake.type, 'handshake_ack')
    assert.ok(handshake.registeredChannels.includes('nativeAgent:setup'))
    for (const provider of ['antigravity', 'muse']) {
      for (const action of ['install', 'update', 'cancelOperation']) {
        const reply = await exchange({ type: 'request', channel: 'nativeAgent:setup', args: [provider, action] })
        assert.equal(reply.type, 'response')
        assert.equal(reply.result.runtime.canInstall, false)
        assert.equal(reply.result.runtime.canUpdate, false)
        assert.equal(reply.result.runtime.operation, undefined)
        if (mode === 'synthetic') assert.equal(reply.result.runtime.blockedReason, 'host-policy')
      }
      const login = await exchange({ type: 'request', channel: 'nativeAgent:setup', args: [provider, 'login'] })
      assert.equal(login.result.state, 'signed-out')
      assert.equal(login.result.terminalLogin, true)
      assert.equal(login.result.url, undefined)
    }
    console.log('PASS authenticated foreign socket denied host mutation and login for both providers')
  } finally {
    ws.close()
  }
}

async function openAi(page, click) {
  await until('workspace opened', async () => {
    await click('Get Started', 'button')
    await click('Setup later', 'button, a')
    return page(() => !!document.querySelector('[aria-label="Select Workspace"]'))
  })
  await until('Settings opened', () => page(() => {
    const button = document.querySelector('nav[aria-label="Main navigation"] button:has(span[title="Settings"])')
    if (!button) return false
    button.click()
    return true
  }))
  await until('AI opened', () => page(() => {
    const title = [...document.querySelectorAll('.settings-item [data-slot="entity-row-title"]')]
      .find(element => element.textContent.trim() === 'AI')
    const button = title?.closest('button')
    if (!button) return false
    button.click()
    return true
  }))
}

export async function verifyNativeSettings(cdp, mode, configFile, receiptFile) {
  assert.equal(process.platform, 'win32')
  assert.ok(['ordinary', 'synthetic'].includes(mode))
  const config = JSON.parse(readFileSync(configFile, 'utf8'))
  const packageReceipt = JSON.parse(readFileSync(receiptFile, 'utf8'))
  const runtimeRoot = join(dirname(configFile), 'native-runtimes')
  const page = (fn, ...args) => cdp.eval(`(${fn.toString()})(...${JSON.stringify(args)})`, 10000)
  const click = (name, scope) => page((label, selector) => {
    const item = [...document.querySelectorAll(selector)].find(element =>
      element.getClientRects().length && element.textContent.trim() === label && !element.disabled)
    if (!item) return false
    item.click()
    return true
  }, name, scope)
  const dialogButton = label => until(label, () => click(label, '[role=dialog] button'))
  const dialogText = label => until(label, () => page(text =>
    document.querySelector('[role=dialog]')?.innerText.includes(text), label))
  const setup = (provider, action) => page(async (providerId, request) => {
    const api = window.electronAPI
    const state = await api.getTransportConnectionState()
    if (state.mode !== 'local' || !state.nativeSetupAttachment) throw new Error('Expected a local workspace attachment')
    return api.setupNativeAgent(providerId, request, state.nativeSetupAttachment)
  }, provider, action)

  await verifyForeignClient(config, mode)
  assert.equal(existsSync(runtimeRoot), false, 'Foreign socket must leave the runtime directory absent')
  await openAi(page, click)

  async function openProvider(providerName) {
    await until('Add connection menu', () => page(() => {
      const button = [...document.querySelectorAll('button')].find(element =>
        /^\+?\s*add connection$/i.test(element.textContent.trim()))
      if (!button) return false
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
      return true
    }))
    await until(providerName, () => click(providerName, '[role=menuitem]'))
    await dialogText(providerName)
    await dialogText('This computer')
  }

  const providers = [['antigravity', 'Google Antigravity'], ['muse', 'Meta Muse Code']]
  const names = {}
  const runId = crypto.randomUUID()
  for (const [provider, providerName] of providers) {
    await openProvider(providerName)
    if (mode === 'ordinary') {
      await dialogText('This provider is unavailable on this host.')
      const hasMutationControls = await page(() => [...document.querySelectorAll('[role=dialog] button')].some(
        button => ['Install', 'Update', 'Continue with Google', 'Sign in'].includes(button.textContent.trim())))
      assert.equal(hasMutationControls, false)
      for (const action of ['install', 'update', 'login']) {
        const response = await setup(provider, action)
        assert.ok(['unsupported', 'missing'].includes(response.state))
        assert.equal(response.runtime?.operation, undefined)
        assert.equal(response.runtime?.canInstall ?? false, false)
        assert.equal(response.runtime?.canUpdate ?? false, false)
      }
      console.log(`PASS ordinary installed Settings and preload RPC refuse ${provider} setup`)
    } else {
      try {
        const { verifyFixtureProvider } = await import('./windows-native-settings-fixture.mjs')
        await verifyFixtureProvider({ provider, page, dialogButton, dialogText, setup, runtimeRoot, until, packageReceipt })
      } catch (error) {
        const visibleText = await page(() => document.querySelector('[role=dialog]')?.innerText.slice(0, 1400)).catch(() => undefined)
        const reply = await setup(provider, 'operationStatus').catch(() => undefined)
        const { kind, blockedReason, installedVersion, availableVersion, operation } = reply?.runtime ?? {}
        console.log(JSON.stringify({ provider, check: error.message, visibleText, state: reply?.state,
          kind, blockedReason, installedVersion, availableVersion, operation }))
        throw error
      }
    }
    if (mode === 'synthetic') {
      await dialogButton('Save')
      await until('saved dialog closed', () => page(() => !document.querySelector('[role=dialog]')))
      await until('saved connection menu', () => page(name => {
        const row = [...document.querySelectorAll('[data-layout="settings-row"]')]
          .find(element => [...element.querySelectorAll('span')].some(span => span.textContent.trim() === name))
        const button = row?.querySelector('button[aria-label="More"]')
        if (!button) return false
        button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
        return true
      }, providerName))
      await until('Rename', () => click('Rename', '[role=menuitem]'))
      const name = `QA ${provider} ${runId}`
      await until('rename input', () => page(value => {
        const input = document.querySelector('[role=dialog] input')
        if (!input) return false
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      }, name))
      await until('rename submitted', () => page(() => {
        const input = document.querySelector('[role=dialog] input')
        if (!input) return false
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
        return true
      }))
      await until('renamed connection displayed', () => page(value => [...document.querySelectorAll('[data-layout="settings-row"]')].some(row => row.innerText.includes(value)), name))
      names[provider] = name
    } else await dialogButton('Close')
    await until('native Settings dialog closed', () => page(() => !document.querySelector('[role=dialog]')))
  }
  if (mode === 'ordinary') assert.equal(existsSync(runtimeRoot), false)
  else writeFileSync(join(dirname(configFile), 'settings-persistence-expected.json'), JSON.stringify(names))
}

// Called only after the lifecycle harness has terminated and relaunched the installed app.
export async function verifyNativeSettingsAfterRestart(cdp, configFile) {
  const names = JSON.parse(readFileSync(join(dirname(configFile), 'settings-persistence-expected.json'), 'utf8'))
  const config = JSON.parse(readFileSync(configFile, 'utf8'))
  for (const provider of ['antigravity', 'muse']) {
    const matches = config.llmConnections.filter(item => item.name === names[provider])
    assert.equal(matches.length, 1)
    assert.equal(matches[0].providerType, provider)
    assert.equal(matches[0].authType, 'none')
    assert.equal(matches[0].defaultModel, 'fixture-model')
    assert.ok(matches[0].models.includes('fixture-model'))
  }
  const page = (fn, ...args) => cdp.eval(`(${fn.toString()})(...${JSON.stringify(args)})`, 10000)
  const click = (name, scope) => page((label, selector) => {
    const item = [...document.querySelectorAll(selector)].find(element => element.getClientRects().length && element.textContent.trim() === label && !element.disabled)
    if (!item) return false
    item.click(); return true
  }, name, scope)
  await openAi(page, click)
  for (const name of Object.values(names)) {
    await until(`restored connection ${name}`, () => page(value => [...document.querySelectorAll('[data-layout="settings-row"]')].some(row => row.innerText.includes(value)), name))
  }
  console.log('PASS both synthetic connections and model metadata persisted across app restart')
}
