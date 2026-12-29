/**
 * Guards the values that let an installed Muskeg Hub update in place (1.0.1 -> 1.0.2 -> ...).
 * Changing any of them strands existing installs: a different appId/GUID or install dir makes the
 * NSIS installer treat the update as a new app, a different artifact name breaks latest*.yml
 * consumers, and a different cache dir name orphans downloaded updates.
 * See docs/releasing.md, "Install identity". Change these only with a migration plan.
 */
import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { parse } from 'yaml'

const ELECTRON_DIR = resolve(import.meta.dir, '..', '..', '..', 'apps', 'electron')
const config = parse(readFileSync(join(ELECTRON_DIR, 'electron-builder.yml'), 'utf8'))

describe('electron-builder install identity', () => {
  it('keeps the app identity stable', () => {
    expect(config.appId).toBe('ca.pocotech.muskeg-hub')
    expect(config.productName).toBe('Muskeg Hub')
    // Drives %LOCALAPPDATA%\Programs\muskeg-hub and the muskeg-hub-updater cache dir.
    expect(config.extraMetadata.name).toBe('muskeg-hub')
    expect(config.nsis.guid).toBe('634936fb-d71a-5523-a5ac-e81b481947e7')
    expect(config.nsis.oneClick).toBe(true)
    expect(config.nsis.perMachine).toBe(false)
  })

  it('uses the GitHub feed with nothing else that would land in app-update.yml', () => {
    // Every publish key is copied into the packaged app-update.yml; release:check
    // --app-update-yml allows only provider/owner/repo/updaterCacheDirName there. electron-builder's
    // GitHub defaults (v-prefixed tags, draft if it ever publishes) are relied on, not spelled out.
    expect(config.publish).toEqual({ provider: 'github', owner: 'tunwinlat', repo: 'muskeg-hub' })
  })

  it('keeps artifact names static (no version in the file name)', () => {
    for (const section of ['win', 'linux', 'mac']) {
      expect(config[section].artifactName).toBe('Muskeg-Hub-${arch}.${ext}')
    }
  })

  it('does not require signed updates while builds are unsigned', () => {
    expect(config.win.publisherName).toBeUndefined()
    expect(config.win.signtoolOptions?.publisherName).toBeUndefined()
    // Never `false`, not even after signing starts (docs/releasing.md, "Signing").
    expect(config.win.verifyUpdateCodeSignature).toBeUndefined()
    expect(config.win.azureSignOptions).toBeUndefined()
  })

  it('build scripts never publish', () => {
    for (const script of ['build-linux.sh', 'build-win.ps1', 'build-dmg.sh']) {
      const text = readFileSync(join(ELECTRON_DIR, 'scripts', script), 'utf8')
      const calls = text.replace(/\\\r?\n/g, ' ').split('\n')
        .filter((line) => /(?:\bnpx |\.bin\/)electron-builder\s/.test(line) && !line.trim().startsWith('#'))
      expect(calls.length).toBeGreaterThan(0)
      for (const call of calls) {
        expect(call).toContain('--publish never')
      }
    }
  })
})
