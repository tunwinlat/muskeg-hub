import { readFileSync, writeSync } from 'node:fs'
import { DurableSettingsInstaller, FixtureDatabase, sha256 } from './windows-installer-journal.ts'
import type { LocalBinding, Release } from './windows-installer-journal.ts'

export const owner: LocalBinding = Object.freeze({
  kind: 'local', userSid: 'S-1-5-21-10-20-30-1001', workspace: 'workspace',
  session: 'session', attachment: 'attachment',
})
const catalog: readonly Release[] = Object.freeze(['antigravity', 'muse'].flatMap(source => {
  const provider = source as Release['provider']
  return ['1', '2', '3'].map(version => {
    const id = provider + '-' + version
    return Object.freeze({
      provider, id, sha256: sha256(Buffer.from(id)), publisher: 'synthetic-' + provider,
    })
  })
}))

interface Mode {
  badHelper?: boolean
  badPublisher?: string
  revokedRelease?: string
  cancel?: boolean
  unhealthy?: boolean
  expireDuringHealth?: boolean
  pause?: 'staged' | 'before-commit' | 'checking'
  binding?: LocalBinding
}

export function openFixture(path: string, ended = new Set<string>(), mode: Mode = {}) {
  let now = 1_000
  let consents = 0
  const journal = new FixtureDatabase(path)
  const installer = new DurableSettingsInstaller(journal, catalog, {
    now: () => now,
    current: binding => binding.kind === owner.kind && binding.userSid === owner.userSid &&
      binding.workspace === owner.workspace && binding.session === owner.session &&
      binding.attachment === owner.attachment,
    verifyHelper: helper => !mode.badHelper && helper.identity === 'MuskegHub.SettingsInstaller.v1' &&
      helper.publisher === 'Muskeg Hub',
    verifyPublisher: (release, bytes) => mode.badPublisher !== release.id &&
      release.publisher === 'synthetic-' + release.provider && sha256(bytes) === release.sha256,
    admitted: release => release.id !== mode.revokedRelease,
    helperExited: id => ended.has(id),
  }, 30)
  const pause = (where: Mode['pause']) => {
    if (mode.pause !== where) return
    writeSync(1, JSON.stringify({ paused: where, consents }) + '\n')
    const gate = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(gate, 0, 0, 30_000)
    throw new Error('Fixture supervisor did not terminate the paused helper')
  }
  return {
    journal, installer,
    run(id: string) {
      const result = installer.run(id, mode.binding ?? owner, {
        consent: () => { consents++; return !mode.cancel },
        payload: release => Buffer.from(release.id),
        afterStaging: () => pause('staged'),
        beforeActivationCommit: () => pause('before-commit'),
        health() {
          pause('checking')
          if (mode.expireDuringHealth) now += 30
          return !mode.unhealthy
        },
      })
      return { result, consents }
    },
  }
}

if (import.meta.main) {
  const request: { database: string; id: string; mode: Mode } = JSON.parse(readFileSync(0, 'utf8'))
  const f = openFixture(request.database, new Set(), request.mode)
  try {
    writeSync(1, JSON.stringify(f.run(request.id)) + '\n')
  } finally {
    f.journal.close()
  }
}
