import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { resolveConfigDir } from '../../../config/paths.ts'
import type { NativeArtifact } from './artifact-catalog.ts'
import { nativeRuntimeAdmission } from './managed-runtime-lock.ts'
import { stageNativePayload, type NativePayloadFetch } from './native-payload.ts'
import type { NativeManagementAction, NativeProvider, NativeRuntimeStatus } from './types.ts'

type OperationStatus = NonNullable<NativeRuntimeStatus['operation']>
type Operation = { owner: string; controller: AbortController; status: OperationStatus; ended: boolean }
type RuntimeHost = {
  isolation: boolean
  artifact?: NativeArtifact
  fetchPayload?: NativePayloadFetch
  installedExternally: () => boolean
  probe: (executable: string, artifact: NativeArtifact, signal: AbortSignal) => Promise<void>
}
const operations = new Map<NativeProvider, Operation>()

function runtimeDirectory(provider: NativeProvider) {
  return resolve(resolveConfigDir(), 'native-runtimes', provider)
}

function fsMissing(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function owned(path: string, directory: boolean) {
  const entry = lstatSync(path)
  if ((directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) ||
    (process.platform !== 'win32' && (entry.uid !== process.getuid?.() || (entry.mode & 0o022)))) {
    throw new Error('Invalid managed runtime path')
  }
  return entry
}

function validateRuntimeDirectory(provider: NativeProvider, create: boolean) {
  const directory = runtimeDirectory(provider)
  const base = resolve(directory, '..')
  if (create) mkdirSync(base, { recursive: true, mode: 0o700 })
  owned(base, true)
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 })
  owned(directory, true)
  return directory
}

export function resolveManagedRuntime(provider: NativeProvider): { path: string; version: string } | undefined {
  let directory: string
  let reference: string
  try {
    directory = validateRuntimeDirectory(provider, false)
    reference = join(directory, 'active.json')
    const size = owned(reference, false).size
    if (size > 1024) throw new Error('Invalid native runtime receipt')
  } catch (error) {
    if (fsMissing(error)) return undefined
    throw error
  }
  const receipt = JSON.parse(readFileSync(reference, 'utf8')) as { generation?: unknown; version?: unknown; platform?: unknown; arch?: unknown }
  if (typeof receipt.generation !== 'string' || !/^generation-[a-zA-Z0-9]{6}$/.test(receipt.generation) ||
    typeof receipt.version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,63}$/.test(receipt.version) ||
    receipt.platform !== process.platform || receipt.arch !== process.arch) throw new Error('Invalid native runtime receipt')
  const generation = join(directory, receipt.generation)
  owned(generation, true)
  const path = join(generation, process.platform === 'win32' ? 'runtime.exe' : 'runtime')
  owned(path, false)
  return { path, version: receipt.version }
}

export function managedRuntimeStatus(provider: NativeProvider, owner: string, authorized: boolean, host: RuntimeHost): NativeRuntimeStatus {
  const candidate = host.artifact
  const activeOperation = operations.get(provider)
  const operation = activeOperation?.owner === owner ? { ...activeOperation.status } : undefined
  let current: ReturnType<typeof resolveManagedRuntime>
  try { current = resolveManagedRuntime(provider) }
  catch { return { kind: 'managed', canInstall: false, canUpdate: false, blockedReason: 'invalid-runtime', operation } }
  const kind = current ? 'managed' : host.installedExternally() ? 'external' : 'missing'
  const blockedReason = !candidate ? 'unsupported-artifact' : !host.isolation ? 'unsupported-isolation' :
    !authorized ? 'host-policy' : kind === 'external' ? 'external-installation' : undefined
  const available = !blockedReason && (!activeOperation || activeOperation.ended)
  return {
    kind, installedVersion: current?.version, availableVersion: candidate?.version, blockedReason, operation,
    canInstall: available && kind === 'missing',
    canUpdate: available && !!candidate && !!current &&
      new Intl.Collator('en', { numeric: true }).compare(candidate.version, current.version) > 0,
  }
}

export function manageNativeRuntime(
  provider: NativeProvider, action: NativeManagementAction, owner: string, authorized: boolean, host: RuntimeHost,
): NativeRuntimeStatus {
  const status = managedRuntimeStatus(provider, owner, authorized, host)
  const operation = operations.get(provider)
  if (!authorized || action === 'operationStatus') return status
  if (action === 'cancelOperation') {
    if (operation?.owner === owner && !operation.ended) operation.controller.abort()
    return managedRuntimeStatus(provider, owner, authorized, host)
  }
  if (operation && !operation.ended) return status
  if (action === 'install' ? !status.canInstall : !status.canUpdate) return status
  const artifact = host.artifact
  if (!artifact) return status
  const release = nativeRuntimeAdmission.enterUpdate(provider)
  if (!release) return { ...status, blockedReason: 'runtime-busy' }
  const controller = new AbortController()
  const next: Operation = { owner, controller, status: { action, phase: 'downloading' }, ended: false }
  operations.set(provider, next)
  const timeout = setTimeout(() => controller.abort(new Error('timeout')), 15 * 60_000)
  timeout.unref()
  void activate(provider, artifact, host, next)
    .finally(() => { clearTimeout(timeout); next.ended = true; release() })
  return managedRuntimeStatus(provider, owner, authorized, host)
}

async function activate(provider: NativeProvider, artifact: NativeArtifact, host: RuntimeHost, operation: Operation) {
  const signal = operation.controller.signal
  let generation: string | undefined
  let manifest: string | undefined
  let activated = false
  try {
    const directory = validateRuntimeDirectory(provider, true)
    generation = mkdtempSync(join(directory, 'generation-'))
    const executable = await stageNativePayload(artifact, generation, signal, () => { operation.status.phase = 'verifying' }, host.fetchPayload)
    if (artifact.format === 'antigravity-tar') unlinkSync(join(generation, '.payload'))
    chmodSync(executable, 0o500)
    operation.status.phase = 'checking'
    await host.probe(executable, artifact, signal)
    if (operation.status.action === 'install' && host.installedExternally()) throw new Error('external runtime')
    signal.throwIfAborted()
    operation.status.phase = 'activating'
    manifest = join(directory, '.active-' + randomUUID())
    writeFileSync(manifest, JSON.stringify({
      generation: basename(generation), version: artifact.version, platform: artifact.platform, arch: artifact.arch,
    }), { mode: 0o600, flag: 'wx' })
    renameSync(manifest, join(directory, 'active.json'))
    activated = true
    operation.status.phase = 'complete'
  } catch {
    const timeout = signal.aborted && signal.reason instanceof Error && signal.reason.message === 'timeout'
    operation.status.reason = timeout ? 'timeout' : signal.aborted ? undefined : operation.status.phase
    operation.status.phase = signal.aborted && !timeout ? 'cancelled' : 'failed'
  } finally {
    // Only remove this operation's private staging paths. Previous generations are retained.
    if (manifest && !activated) { try { rmSync(manifest, { force: true }) } catch {} }
    if (generation && !activated) { try { rmSync(generation, { recursive: true, force: true }) } catch {} }
  }
}
