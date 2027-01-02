import { execFile } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { mkdtemp, realpath, rmdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import type { WindowsDirectOperation, WindowsDirectProvider, WindowsDirectRuntimeGrant } from './contract.ts'
import { getTrustedWindowsDirectExecutable, isWindowsDirectApprovalIdentityCurrent, isWindowsDirectTrustCurrent, readWindowsDirectApproval, windowsDosPath } from './trust.ts'

export type { WindowsDirectOperation, WindowsDirectProvider, WindowsDirectRuntimeGrant } from './contract.ts'

const run = promisify(execFile)
const local = (path: string) => /^[a-z]:\\/i.test(path) && !/[\x00-\x1f]/.test(path)
let lastHostProbe: { launcher: string; result: Promise<unknown> } | undefined

/** The issuer's canonical directory and bigint device/inode are both required. */
export function isWindowsDirectCwdCurrent(cwd: string, expected: string | undefined, identity: string | undefined): boolean {
  try {
    if (!expected || !identity || cwd !== expected || windowsDosPath(realpathSync(cwd)) !== expected) return false
    const info = statSync(cwd, { bigint: true })
    return info.isDirectory() && info.ino !== 0n && `${info.dev}:${info.ino}` === identity
  } catch { return false }
}

function installedDirectLauncher(): { launcher: string; resources: string } | undefined {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (process.platform !== 'win32' || !resources || !local(resources)) return
  return { resources, launcher: win32.join(resources, 'native-agent', 'muskeg-direct-provider.exe') }
}

export function windowsDirectChildEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const allowed = new Set([
    'appdata', 'commonprogramfiles', 'commonprogramfiles(x86)', 'comspec', 'homedrive',
    'homepath', 'localappdata', 'os', 'path', 'pathext', 'processor_architecture',
    'programdata', 'programfiles', 'programfiles(x86)', 'public', 'systemdrive',
    'systemroot', 'temp', 'tmp', 'userdomain', 'username', 'userprofile', 'windir',
  ])
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    const name = key.toLowerCase()
    if (value && allowed.has(name)) {
      env[name.toUpperCase()] = name === 'path'
        ? value.split(';').filter(entry => local(entry)).join(';')
        : value
    }
  }
  return env
}

export interface PreparedWindowsDirectRuntime {
  readonly operation: WindowsDirectOperation
  readonly executable: string
  readonly runtimeIdentity: string
  readonly cwd: string
  readonly temporaryRoot?: string
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
  isCurrent(): boolean
  command(args: readonly string[]): { executable: string; args: string[] }
  dispose(): Promise<void>
}

async function canonicalDirectory(path: string): Promise<string> {
  if (!local(path)) throw new Error('Windows direct provider requires a local directory.')
  const directory = windowsDosPath(await realpath(path))
  if (!local(directory) || !(await stat(directory)).isDirectory()) throw new Error('Windows direct provider directory is unavailable.')
  return directory
}

/** Advisory capabilities for host-owned policy. Each launch still proves executable and token identity. */
export async function windowsDirectProviderReport(provider: WindowsDirectProvider,
  privacy: WindowsDirectRuntimeGrant['privacy'] = 'public') {
  const unsupported = { availability: 'unsupported' as const, providerHistory: true, outsideWorkspace: true }
  const host = installedDirectLauncher()
  const approved = readWindowsDirectApproval(provider)
  if (!host || !approved || (privacy === 'standard-private' && provider !== 'muse')) return unsupported
  try {
    if (lastHostProbe?.launcher !== host.launcher) {
      const result = run(host.launcher, ['--probe'], { cwd: host.resources, env: windowsDirectChildEnvironment(process.env),
        windowsHide: true, timeout: 5000, maxBuffer: 4096 })
      lastHostProbe = { launcher: host.launcher, result }
      void result.catch(() => { if (lastHostProbe?.result === result) lastHostProbe = undefined })
    }
    await lastHostProbe.result
    if (!isWindowsDirectTrustCurrent(provider, approved)) return unsupported
    return { availability: 'limited' as const, providerIdentity: `${provider}:${approved.approvalId}`,
      providerHistory: true, outsideWorkspace: true }
  } catch { return unsupported }
}

/** Build an operation from the desktop-owned executable approval and the server-owned grant. */
export async function prepareWindowsDirectRuntime(grant: WindowsDirectRuntimeGrant | undefined,
  provider: WindowsDirectProvider, operation: WindowsDirectOperation, requestedCwd?: string,
  cancel?: AbortSignal): Promise<PreparedWindowsDirectRuntime> {
  const host = installedDirectLauncher()
  if (!host || !grant || grant.provider !== provider || grant.operation !== operation ||
      !grant.workspaceId || !grant.attachmentId || !grant.policyGeneration || !grant.approvalIdentity ||
      operation === 'turn' && (!grant.sessionId || !grant.expectedCwd || !grant.expectedCwdIdentity) ||
      grant.privacy !== 'public' && (grant.privacy !== 'standard-private' || operation !== 'turn')) {
    throw new Error('Windows direct provider authority is unavailable.')
  }
  const approvedGrant = { ...grant }
  const signal = cancel ? AbortSignal.any([cancel, approvedGrant.signal]) : approvedGrant.signal
  const authorized = () => !signal.aborted && grant.provider === approvedGrant.provider &&
    grant.operation === approvedGrant.operation && grant.workspaceId === approvedGrant.workspaceId &&
    grant.workspaceRoot === approvedGrant.workspaceRoot && grant.attachmentId === approvedGrant.attachmentId &&
    grant.policyGeneration === approvedGrant.policyGeneration && grant.privacy === approvedGrant.privacy &&
    grant.sessionId === approvedGrant.sessionId && grant.signal === approvedGrant.signal &&
    grant.approvalIdentity === approvedGrant.approvalIdentity && grant.expectedCwd === approvedGrant.expectedCwd &&
    grant.expectedCwdIdentity === approvedGrant.expectedCwdIdentity &&
    isWindowsDirectApprovalIdentityCurrent(provider, approvedGrant.approvalIdentity) && grant.isCurrent()
  if (!authorized()) throw new Error('Windows direct provider authority expired.')
  const env = windowsDirectChildEnvironment(process.env)
  const { launcher, resources } = host
  const approved = await getTrustedWindowsDirectExecutable(provider)
  if (!approved || `${provider}:${approved.approvalId}` !== approvedGrant.approvalIdentity) throw new Error('Approve this provider executable in local Desktop settings.')
  if (!local(launcher) || !local(approved.executable)) throw new Error('Windows direct provider launcher is unavailable.')
  let turnCwd: string | undefined
  const isCurrent = () => authorized() && isWindowsDirectTrustCurrent(provider, approved) &&
    (operation !== 'turn' || isWindowsDirectCwdCurrent(turnCwd ?? approvedGrant.expectedCwd!, approvedGrant.expectedCwd, approvedGrant.expectedCwdIdentity))
  if (!isCurrent()) throw new Error('Windows direct provider authority expired.')
  try {
    await run(launcher, ['--probe'], { cwd: resources, env, windowsHide: true, timeout: 5000, maxBuffer: 4096, signal })
  } catch {
    throw new Error('Windows direct providers require a non-elevated interactive desktop and the packaged launcher.')
  }
  if (!isCurrent()) throw new Error('Windows direct provider authority expired.')

  const root = await canonicalDirectory(approvedGrant.workspaceRoot)
  if (!isCurrent()) throw new Error('Windows direct provider authority expired.')
  let temporary: string | undefined
  const dispose = async () => {
    if (!temporary) return
    try { await rmdir(temporary) } catch { /* Retain any provider-owned files. */ }
  }
  try {
    const probeDirectory = (path: string) => run(launcher, ['--probe-directory', path],
      { cwd: resources, env, windowsHide: true, timeout: 5000, maxBuffer: 4096, signal })
    const tempRoot = operation !== 'turn' || approvedGrant.privacy === 'standard-private'
      ? await canonicalDirectory(tmpdir()) : undefined
    if (tempRoot) await probeDirectory(tempRoot)
    if (operation !== 'turn' && tempRoot) temporary = await mkdtemp(win32.join(tempRoot, 'muskeg-provider-account-'))
    const cwd = await canonicalDirectory(operation === 'turn' ? requestedCwd ?? approvedGrant.workspaceRoot : temporary!)
    if (operation === 'turn') {
      turnCwd = cwd
      if (!isCurrent()) throw new Error('Windows direct provider working directory changed.')
      const relative = win32.relative(root, cwd)
      if (win32.isAbsolute(relative) || relative === '..' || relative.startsWith('..\\')) {
        throw new Error('Windows direct provider working directory is outside the granted workspace.')
      }
    }
    await probeDirectory(cwd)
    if (!isCurrent()) throw new Error('Windows direct provider authority expired.')
    return Object.freeze({
      operation,
      executable: approved.executable,
      runtimeIdentity: `${approved.approvalId}:${approved.digest}`,
      cwd, env, signal, isCurrent, dispose,
      temporaryRoot: approvedGrant.privacy === 'standard-private' ? tempRoot : undefined,
      command(args: readonly string[]) {
        if (!isCurrent()) throw new Error('Windows direct provider authority expired.')
        return { executable: launcher, args: ['--run', String(process.pid), provider, approved.digest, approved.executable, ...args] }
      },
    })
  } catch (error) {
    await dispose()
    throw error
  }
}
