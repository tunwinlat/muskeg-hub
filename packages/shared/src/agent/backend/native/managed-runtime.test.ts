import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { create as createTar } from 'tar'
import { nativeRuntimeAdmission } from './managed-runtime-lock.ts'
import { manageNativeRuntime, resolveManagedRuntime } from './managed-runtime.ts'
import type { NativeArtifact } from './artifact-catalog.ts'

const priorProfile = process.env.CRAFT_CONFIG_DIR
let profile: string
beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'native-runtime-'))
  process.env.CRAFT_CONFIG_DIR = profile
})
afterEach(() => {
  if (priorProfile === undefined) delete process.env.CRAFT_CONFIG_DIR
  else process.env.CRAFT_CONFIG_DIR = priorProfile
  rmSync(profile, { force: true, recursive: true })
})

function fixture(version = '1.2.3') {
  const payload = Buffer.alloc(64)
  payload.writeUInt32BE(0x7f454c46)
  payload[4] = 2
  payload[5] = 1
  payload.writeUInt16LE(0x3e, 18)
  const artifact: NativeArtifact = {
    platform: 'linux', arch: 'x64', version, url: 'https://example.test/runtime',
    algorithm: 'sha256', digest: createHash('sha256').update(payload).digest('hex'),
    size: payload.length, format: 'executable',
  }
  const fetchPayload = mock(async () => new Response(new Uint8Array(payload)))
  return { artifact, isolation: true, installedExternally: () => false, probe: mock(async () => {}), fetchPayload }
}

const stage = (action: Parameters<typeof manageNativeRuntime>[1], host: ReturnType<typeof fixture>, owner = 'owner') =>
  manageNativeRuntime('muse', action, owner, true, host)

async function settle(host: ReturnType<typeof fixture>) {
  for (let attempts = 0; attempts < 200; attempts++) {
    const result = stage('operationStatus', host)
    if (['complete', 'failed', 'cancelled'].includes(result.operation?.phase ?? '')) return result
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Native setup fixture did not settle')
}

describe.skipIf(process.platform !== 'linux' || process.arch !== 'x64')('managed native release activation', () => {
  it('publishes a verified generation and preserves it on corrupt or incompatible updates', async () => {
    const original = fixture()
    expect(stage('install', original).operation?.phase).toBe('downloading')
    expect((await settle(original)).operation?.phase).toBe('complete')
    const first = resolveManagedRuntime('muse')
    expect(first?.version).toBe('1.2.3')

    const corrupt = fixture('1.3.0')
    corrupt.artifact.digest = '0'.repeat(64)
    stage('update', corrupt)
    expect((await settle(corrupt)).operation).toMatchObject({ phase: 'failed', reason: 'verifying' })
    expect(corrupt.probe).not.toHaveBeenCalled()
    expect(resolveManagedRuntime('muse')).toEqual(first)

    const incompatible = fixture('1.3.0')
    incompatible.probe.mockRejectedValueOnce(new Error('loader rejected image'))
    stage('update', incompatible)
    expect((await settle(incompatible)).operation).toMatchObject({ phase: 'failed', reason: 'checking' })
    expect(resolveManagedRuntime('muse')).toEqual(first)

    const upgrade = fixture('1.3.0')
    stage('update', upgrade)
    expect((await settle(upgrade)).operation?.phase).toBe('complete')
    expect(resolveManagedRuntime('muse')?.version).toBe('1.3.0')
    expect(stage('operationStatus', original).canUpdate).toBe(false)
  })

  it('extracts only the expected Antigravity executable from a verified archive', async () => {
    const host = fixture()
    const files = join(profile, 'archive-input')
    mkdirSync(files)
    const source = await host.fetchPayload()
    writeFileSync(join(files, 'antigravity'), new Uint8Array(await source.arrayBuffer()))
    writeFileSync(join(files, 'ignored'), 'fixture')
    const tar = join(profile, 'fixture.tar')
    await createTar({ cwd: files, file: tar }, ['antigravity', 'ignored'])
    const payload = gzipSync(readFileSync(tar))
    Object.assign(host.artifact, { format: 'antigravity-tar', size: payload.length,
      digest: createHash('sha256').update(payload).digest('hex') })
    host.fetchPayload.mockImplementation(async () => new Response(new Uint8Array(payload)))
    stage('install', host)
    const result = await settle(host)
    expect(result.operation?.phase).toBe('complete')
    const executable = resolveManagedRuntime('muse')!.path
    expect(readFileSync(executable).readUInt32BE(0)).toBe(0x7f454c46)
    expect(() => readFileSync(join(executable, '..', 'ignored'))).toThrow()
  })

  it('requires host authority and isolation, leaves external runtimes alone, and respects active processes', () => {
    const host = fixture()
    expect(manageNativeRuntime('muse', 'install', 'owner', false, host).blockedReason).toBe('host-policy')
    expect(stage('install', { ...host, isolation: false }).blockedReason).toBe('unsupported-isolation')
    expect(stage('install', { ...host, installedExternally: () => true }).kind).toBe('external')
    const release = nativeRuntimeAdmission.enterProcess('muse')!
    try { expect(stage('install', host).blockedReason).toBe('runtime-busy') }
    finally { release() }
    expect(host.fetchPayload).not.toHaveBeenCalled()
  })

  it('binds operation visibility and cancellation to the requester', async () => {
    const host = fixture()
    let entered!: () => void
    const checking = new Promise<void>(resolve => { entered = resolve })
    let resume!: () => void
    host.probe.mockImplementation(() => new Promise<void>(resolve => { resume = resolve; entered() }))
    stage('install', host)
    await checking
    expect(stage('operationStatus', host, 'other').operation).toBeUndefined()
    stage('cancelOperation', host, 'other')
    expect(stage('operationStatus', host).operation?.phase).toBe('checking')
    stage('cancelOperation', host)
    resume()
    expect((await settle(host)).operation?.phase).toBe('cancelled')
    expect(resolveManagedRuntime('muse')).toBeUndefined()
  })
})
