import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export async function verifyFixtureProvider({ provider, page, dialogButton, dialogText, setup, runtimeRoot, until, packageReceipt }) {
  const stateRoot = join(dirname(runtimeRoot), 'windows-native-settings-qa')
  const account = join(stateRoot, provider + '.account')
  const event = join(stateRoot, provider + '.event')
  const runtime = join(runtimeRoot, provider)
  const receiptFile = join(runtime, 'active.json')
  const scenario = (version, payload, login) => writeFileSync(join(stateRoot, provider + '.json'),
    JSON.stringify({ version, payload, login }))
  const readReceipt = () => JSON.parse(readFileSync(receiptFile, 'utf8'))
  function checkRuntime(version) {
    const receipt = readReceipt()
    assert.equal(receipt.version, version)
    assert.equal(receipt.platform, 'win32')
    assert.equal(receipt.arch, 'x64')
    assert.match(receipt.generation, /^generation-[a-zA-Z0-9]{6}$/)
    const binary = readFileSync(join(runtime, receipt.generation, 'runtime.exe'))
    const hash = createHash('sha256').update(binary).digest('hex')
    assert.equal(hash, packageReceipt.fixtureSha256[version].toLowerCase())
    return receipt
  }

  await dialogText('Not installed')
  await dialogButton('Install')
  await dialogText('Installation complete.')
  await dialogText('Installed version: 1.0.0')
  const original = checkRuntime('1.0.0')
  assert.equal(existsSync(account), false, 'Installation must not sign in')

  await dialogText('Sign in to the provider account.')
  scenario('2.0.0', 'corrupt', 'hold')
  await dialogButton('Check again')
  await dialogText('Available version: 2.0.0')
  await dialogButton('Update')
  await dialogText('Installation failed. Try again.')
  assert.equal((await setup(provider, 'operationStatus')).runtime.operation?.reason, 'verifying')
  assert.deepEqual(checkRuntime('1.0.0'), original)
  assert.deepEqual(readdirSync(runtime).sort(), ['active.json', original.generation].sort())

  scenario('2.0.0', 'hold', 'hold')
  await dialogButton('Update')
  await dialogText('Downloading…')
  await dialogButton('Cancel')
  await dialogText('Installation cancelled.')
  assert.deepEqual(checkRuntime('1.0.0'), original)
  assert.deepEqual(readdirSync(runtime).sort(), ['active.json', original.generation].sort())

  scenario('2.0.0', 'valid', 'hold')
  await dialogButton('Update')
  await dialogText('Installed version: 2.0.0')
  const updated = checkRuntime('2.0.0')
  assert.notEqual(updated.generation, original.generation)
  assert.ok(existsSync(join(runtime, original.generation, 'runtime.exe')))
  console.log(`PASS ${provider} installed, rejected same-size corrupt update, cancelled update and activated version 2`)

  const loginLabel = provider === 'antigravity' ? 'Continue with Google' : 'Sign in'
  await dialogButton(loginLabel)
  await dialogText('Waiting for sign-in…')
  await until('fixture received login request', () => existsSync(event) && readFileSync(event, 'utf8') === 'login-started')
  if (provider === 'muse') {
    await dialogText('FIXTURE-ONLY')
    assert.equal(await page(() => {
      const link = [...document.querySelectorAll('[role=dialog] a')].find(
        element => element.textContent.trim() === 'Open verification page')
      if (link?.href !== 'https://auth.meta.com/fixture') return false
      // The real UI must display an adapter-approved URL. Stop the native
      // click before renderer or browser handling and verify that it was stopped.
      const decline = event => { event.preventDefault(); event.stopImmediatePropagation() }
      window.addEventListener('click', decline, { capture: true, once: true })
      try {
        return !link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      } finally {
        window.removeEventListener('click', decline, true)
      }
    }), true)
    console.log('PASS synthetic Meta verification action intercepted before navigation')
  }
  await dialogButton('Cancel')
  await dialogText('Sign-in cancelled.')
  if (provider === 'muse') {
    await until('fixture acknowledged login cancellation', () => readFileSync(event, 'utf8') === 'login-cancelled')
  }
  await until('cancelled login child exited', () =>
    readdirSync(process.env.TEMP).every(name => !name.startsWith('native-settings-fixture-')))
  assert.equal(existsSync(account), false)

  scenario('2.0.0', 'valid', 'fail')
  await dialogButton('Check again')
  await dialogButton(loginLabel)
  await dialogText('The host could not verify the connection.')
  assert.equal(existsSync(account), false)

  scenario('2.0.0', 'valid', 'success')
  await dialogButton('Check again')
  await dialogButton(loginLabel)
  await dialogText('Account verified.')
  await until('synthetic model displayed', () => page(() =>
    !!document.querySelector('[role=dialog] option[value="fixture-model"]')))
  assert.equal(readFileSync(account, 'utf8'), 'fixture')
  console.log(`PASS ${provider} login cancellation drained the child, login failure stayed signed out and success exposed the fixture model`)
}
