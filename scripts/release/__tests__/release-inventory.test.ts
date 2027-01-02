import { afterEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { checkInventory, releasePlan } from '../release-inventory'

const script = resolve(import.meta.dir, '..', 'release-inventory.ts')
const windowsLinux = [
  'Muskeg-Hub-x64.exe', 'Muskeg-Hub-x64.exe.blockmap', 'Muskeg-Hub-x86_64.AppImage',
  'SHA256SUMS', 'latest-linux.yml', 'latest.yml',
]
const full = [
  'Muskeg-Hub-arm64.dmg', 'Muskeg-Hub-arm64.zip', 'Muskeg-Hub-x64.dmg',
  'Muskeg-Hub-x64.exe', 'Muskeg-Hub-x64.exe.blockmap', 'Muskeg-Hub-x64.zip',
  'Muskeg-Hub-x86_64.AppImage', 'SHA256SUMS', 'latest-linux.yml', 'latest-mac.yml', 'latest.yml',
]
const row = (name: string) => `${'a'.repeat(64)}  ${name}\n`
const fixtureDirs: string[] = []

afterEach(() => {
  for (const dir of fixtureDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function fixture(names: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'release-inventory-'))
  fixtureDirs.push(dir)
  for (const name of names) writeFileSync(join(dir, name), 'payload')
  writeFileSync(join(dir, 'SHA256SUMS'), names.filter((name) => name !== 'SHA256SUMS').map(row).join(''))
  return dir
}

function cli(...args: string[]) {
  const child = Bun.spawnSync([process.execPath, script, ...args], { stdout: 'pipe', stderr: 'pipe' })
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
}

describe('release inventory', () => {
  it('selects the exact documented inventories and excludes Mac only for v1.0.5 and v1.0.6', () => {
    for (const [tag, names, mac] of [
      ['v1.0.5', windowsLinux, false], ['v1.0.4', full, true], ['v1.0.6', windowsLinux, false], ['v1.0.7', full, true],
      ['v2.0.0', full, true],
    ] as const) {
      const plan = releasePlan(tag)
      expect(plan.includeMacos).toBe(mac)
      const inventory = readFileSync(resolve(import.meta.dir, '../../..', plan.assetInventory), 'utf8')
      expect(inventory).toBe(`${names.join('\n')}\n`)
      expect(cli('plan', tag)).toEqual({
        code: 0, stdout: `include_macos=${mac}\nasset_inventory=${plan.assetInventory}\n`, stderr: '',
      })
      expect(() => checkInventory(tag, fixture([...names]))).not.toThrow()
    }
  })

  it('rejects malformed and non-exact tags and invalid CLI arguments', () => {
    for (const tag of ['', '1.0.5', 'v01.0.5', 'v1.0.5-beta', ' v1.0.5', 'v1.0.5\n', 'v1.0']) {
      const result = cli('plan', tag)
      expect(result.code).not.toBe(0)
      expect(result.stdout).toBe('')
    }
    for (const args of [[], ['plan', 'v1.0.5', 'extra'], ['check', 'v1.0.5'], ['unknown', 'v1.0.5']]) {
      expect(cli(...args).code).not.toBe(0)
    }
  })

  it('rejects missing and unexpected files, including Mac files for v1.0.5', () => {
    const missing = fixture(windowsLinux.filter((name) => name !== 'latest.yml'))
    expect(() => checkInventory('v1.0.5', missing)).toThrow('missing: latest.yml')
    const extra = fixture(windowsLinux)
    writeFileSync(join(extra, 'Muskeg-Hub-arm64.dmg'), 'payload')
    expect(() => checkInventory('v1.0.5', extra)).toThrow('extra: Muskeg-Hub-arm64.dmg')
    expect(() => checkInventory('v1.0.7', fixture(windowsLinux))).toThrow('missing:')
  })

  it('requires regular nonempty files and refuses directories', () => {
    const empty = fixture(windowsLinux)
    writeFileSync(join(empty, 'latest.yml'), '')
    expect(() => checkInventory('v1.0.5', empty)).toThrow('nonempty regular file')
    const directory = fixture(windowsLinux.filter((name) => name !== 'latest.yml'))
    mkdirSync(join(directory, 'latest.yml'))
    expect(() => checkInventory('v1.0.5', directory)).toThrow('nonempty regular file')
  })

  // Windows developer accounts may lack permission to create symlinks; release checks run on Ubuntu.
  it.skipIf(process.platform === 'win32')('rejects a symlink to a regular file on POSIX', () => {
    const linked = fixture(windowsLinux.filter((name) => name !== 'latest.yml'))
    symlinkSync(join(linked, 'latest-linux.yml'), join(linked, 'latest.yml'))
    expect(() => checkInventory('v1.0.5', linked)).toThrow('nonempty regular file')
  })

  it('rejects missing, duplicate, extra, self-referential and noncanonical checksum rows', () => {
    const payloads = windowsLinux.filter((name) => name !== 'SHA256SUMS')
    const valid = payloads.map(row).join('')
    for (const sums of [
      payloads.slice(1).map(row).join(''), valid + row(payloads[0]!), valid + row('unexpected'),
      valid + row('SHA256SUMS'), valid + row('../latest.yml'), valid + row('dir\\latest.yml'),
      valid.replace('  ', ' *'), valid.replace(/\n$/, ''), valid + '\n',
    ]) {
      const dir = fixture(windowsLinux)
      writeFileSync(join(dir, 'SHA256SUMS'), sums)
      const result = cli('check', 'v1.0.5', dir)
      expect(result.code).not.toBe(0)
      expect(result.stdout).toBe('')
    }
    const validDir = fixture(windowsLinux)
    expect(cli('check', 'v1.0.5', validDir)).toEqual({ code: 0, stdout: '', stderr: '' })
  })
})
