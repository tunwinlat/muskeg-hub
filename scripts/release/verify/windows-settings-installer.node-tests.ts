import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { SettingsRuntimeInstaller, SyntheticRuntimeInstaller } from './windows-settings-installer.ts'
import type { CatalogRelease } from './windows-settings-installer.ts'

function fixture(provider: CatalogRelease['provider'] = 'antigravity') {
  const versions = ['1', '2', '3'].map(version => {
    const bytes = Buffer.from(provider + '-fixture-' + version)
    const release: CatalogRelease = Object.freeze({
      provider, id: 'release-' + version, version, size: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    })
    return { release, bytes }
  })
  const revoked = new Set<string>()
  let desired = 0
  const catalog = {
    desired: () => revoked.has(versions[desired]!.release.id) ? undefined : versions[desired]!.release,
    admissible: (requestedProvider: string, id: string) => requestedProvider === provider && !revoked.has(id)
      ? versions.find(entry => entry.release.id === id)?.release : undefined,
  }
  const staged: string[] = []
  let prompts = 0
  let consent: 'allowed' | 'cancelled' = 'allowed'
  let beforeStageReply: Promise<void> | undefined
  let behavior: 'normal' | 'wrong-version' | 'wrong-bytes' | 'wrong-root' | 'interrupted' | 'lost-reply' = 'normal'
  const adapter = new SyntheticRuntimeInstaller(catalog, {
    async consent() { prompts++; return consent },
    async stage(release) {
      await beforeStageReply
      const bytes = Uint8Array.from(versions.find(entry => entry.release.id === release.id)!.bytes)
      staged.push(release.id)
      if (behavior === 'interrupted') throw new Error('interrupted after staging')
      if (behavior === 'wrong-bytes') bytes[0]! ^= 1
      return {
        releaseId: behavior === 'wrong-version' ? 'unselected-release' : release.id,
        protectedRoot: behavior !== 'wrong-root', bytes,
      }
    },
    afterCommit() {
      if (behavior === 'lost-reply') throw new Error('reply interrupted')
    },
  })
  let authorized = true
  const settings = new SettingsRuntimeInstaller(catalog, adapter, () => authorized)
  return {
    provider, adapter, settings, staged, revoked,
    choose: (version: number) => { desired = version - 1 },
    consent: (value: typeof consent) => { consent = value },
    behave: (value: typeof behavior) => { behavior = value },
    pause: (promise: Promise<void>) => { beforeStageReply = promise },
    deny: () => { authorized = false },
    prompts: () => prompts,
    click: (action: 'install' | 'update') => settings.request({ provider, action }),
    status: () => settings.status(provider),
  }
}

test('one Settings action installs and updates each provider, with read-only status polling', async () => {
  for (const provider of ['antigravity', 'muse'] as const) {
    const f = fixture(provider)
    assert.equal(await f.click('install'), 'activated')
    assert.equal(f.status().version, '1')
    f.choose(2)
    assert.equal(await f.click('update'), 'activated')
    for (let polls = 0; polls < 320; polls++) assert.equal(f.status().version, '2')
    assert.deepEqual(f.staged, ['release-1', 'release-2'])
    assert.equal(f.prompts(), 2)
  }
})

test('rejects extra installer parameters and unauthorized Settings requests', async () => {
  const f = fixture()
  const intent = { provider: f.provider, action: 'install' }
  for (const extras of [{ releaseId: 'release-3' }, { path: 'unused' }, { args: ['unused'] }]) {
    assert.equal(await f.settings.request({ ...intent, ...extras }), 'refused')
  }
  f.deny()
  assert.equal(await f.settings.request(intent), 'refused')
  assert.equal(f.prompts(), 0)
  assert.deepEqual(f.staged, [])
})

test('simulated UAC cancellation preserves the active version and permits an explicit retry', async () => {
  const f = fixture()
  assert.equal(await f.click('install'), 'activated')
  const initial = f.status()
  f.choose(2)
  f.consent('cancelled')
  assert.equal(await f.click('update'), 'consent-cancelled')
  assert.deepEqual(f.status(), initial)
  assert.deepEqual(f.staged, ['release-1'])
  f.consent('allowed')
  assert.equal(await f.click('update'), 'activated')
  assert.equal(f.status().version, '2')
})

test('rejects wrong version, same-size corrupted bytes, and an unprotected staged root', async () => {
  const f = fixture()
  assert.equal(await f.click('install'), 'activated')
  const initial = f.status()
  f.choose(2)
  for (const error of ['wrong-version', 'wrong-bytes', 'wrong-root'] as const) {
    f.behave(error)
    assert.equal(await f.click('update'), 'verification-failed')
    assert.deepEqual(f.status(), initial)
  }
})

test('reconciles interruption on either side of the activation commit', async () => {
  const f = fixture()
  assert.equal(await f.click('install'), 'activated')
  const initial = f.status()
  f.choose(2)
  f.behave('interrupted')
  assert.equal(await f.click('update'), 'interrupted')
  assert.deepEqual(f.status(), initial)
  f.behave('lost-reply')
  assert.equal(await f.click('update'), 'activated')
  assert.equal(f.status().version, '2')
  assert.equal(await f.click('update'), 'already-current')
  assert.equal(f.prompts(), 3)
  assert.deepEqual(f.staged, ['release-1', 'release-2', 'release-2'])
})

test('blocks overlapping install requests and rejects stale catalog selection before activation', async () => {
  const f = fixture()
  assert.equal(await f.click('install'), 'activated')
  f.choose(2)
  const ready = Promise.withResolvers<void>()
  f.pause(ready.promise)
  const attempt = f.click('update')
  assert.equal(await f.click('update'), 'busy')
  f.choose(3)
  ready.resolve()
  assert.equal(await attempt, 'refused')
  assert.equal(f.status().version, '1')
  assert.equal(await f.click('update'), 'activated')
  assert.equal(f.status().version, '3')
  assert.equal(f.prompts(), 3)
})

test('rolls back the exact failed activation to a verified prior version', async () => {
  const f = fixture()
  assert.equal(await f.click('install'), 'activated')
  const old = f.status()
  f.choose(2)
  assert.equal(await f.click('update'), 'activated')
  const updated = f.status()
  assert.equal(f.adapter.reportUnhealthy(f.provider, old.requestId!), 'refused')
  assert.deepEqual(f.status(), updated)
  assert.equal(f.adapter.reportUnhealthy(f.provider, updated.requestId!), 'rolled-back')
  assert.equal(f.status().version, '1')
  assert.equal(f.status().available, true)
  assert.equal(f.status().generation, updated.generation + 1)
})

test('refuses rollback to a revoked version and marks the current failed activation unavailable', async () => {
  const f = fixture()
  assert.equal(await f.click('install'), 'activated')
  f.choose(2)
  assert.equal(await f.click('update'), 'activated')
  const updated = f.status()
  f.revoked.add('release-1')
  assert.equal(f.adapter.reportUnhealthy(f.provider, updated.requestId!), 'unavailable')
  assert.equal(f.status().version, '2')
  assert.equal(f.status().available, false)
})
