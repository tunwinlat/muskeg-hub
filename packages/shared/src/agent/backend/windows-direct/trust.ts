import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { win32 } from 'node:path'

export const WINDOWS_DIRECT_PROVIDERS = ['codex', 'antigravity', 'muse'] as const
export type WindowsDirectProvider = typeof WINDOWS_DIRECT_PROVIDERS[number]
export type WindowsDirectFingerprint = Readonly<{ executable: string; digest: string }>
export type WindowsDirectApproval = WindowsDirectFingerprint & Readonly<{ approvalId: string }>

const executableNames: Record<WindowsDirectProvider, string> = {
  codex: 'codex.exe', antigravity: 'agy.exe', muse: 'muse.exe',
}
const MAX_EXE_BYTES = 640 * 1024 * 1024

export function isWindowsDirectProvider(provider: unknown): provider is WindowsDirectProvider {
  return (WINDOWS_DIRECT_PROVIDERS as readonly unknown[]).includes(provider)
}

export function isWindowsDirectExecutablePath(path: unknown, provider: WindowsDirectProvider): path is string {
  return isWindowsDirectProvider(provider) && typeof path === 'string' && path.length <= 1024 && /^[a-z]:\\/i.test(path) &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>:"/|?*]/u.test(path.slice(2)) &&
    path.slice(3).split('\\').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part)) &&
    win32.basename(path).toLowerCase() === executableNames[provider]
}

export function isWindowsDirectApproval(value: unknown, provider: WindowsDirectProvider): value is WindowsDirectApproval {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Partial<WindowsDirectApproval>
  return Object.keys(record).sort().join(',') === 'approvalId,digest,executable' &&
    isWindowsDirectExecutablePath(record.executable, provider) &&
    typeof record.digest === 'string' && /^[a-f0-9]{64}$/.test(record.digest) &&
    typeof record.approvalId === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(record.approvalId)
}

export function sameWindowsDirectApproval(a: WindowsDirectApproval | undefined, b: WindowsDirectApproval): boolean {
  return !!a && a.approvalId === b.approvalId && a.executable === b.executable && a.digest === b.digest
}

/** Bind device approvals to this Windows installation even for a roaming user profile. */
export async function readWindowsDirectMachineBinding(): Promise<string | undefined> {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !/^[a-z]:\\[^/\0\r\n]+$/i.test(root)) return
  return new Promise(resolve => {
    execFile(win32.join(root, 'System32', 'reg.exe'), [
      'query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64',
    ], {
      cwd: win32.join(root, 'System32'),
      env: { SystemRoot: root, WINDIR: root },
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 2048,
    }, (error, stdout) => {
      const match = !error && stdout.match(/\bMachineGuid\s+REG_SZ\s+([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})(?:\s|$)/i)
      resolve(match ? createHash('sha256').update('muskeg-hub/windows-direct/v1\0').update(match[1]!.toLowerCase()).digest('hex') : undefined)
    })
  })
}

/** The picker makes the drive check without launching the selected executable. */
async function isWindowsDirectFixedDrive(path: string): Promise<boolean> {
  const root = process.env.SystemRoot
  if (!root || !/^[a-z]:\\[^/\0\r\n]+$/i.test(root)) return false
  const drive = path.slice(0, 3)
  return new Promise(resolve => {
    execFile(win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      '[Console]::Write(([System.IO.DriveInfo]::new($env:MUSKEG_DIRECT_DRIVE)).DriveType.ToString())',
    ], {
      cwd: win32.join(root, 'System32'),
      env: { SystemRoot: root, WINDIR: root, MUSKEG_DIRECT_DRIVE: drive },
      windowsHide: true,
      timeout: 3000,
      maxBuffer: 1024,
    }, (error, stdout) => resolve(!error && stdout.trim() === 'Fixed'))
  })
}

export function windowsDosPath(resolved: string): string {
  // Windows can spell a resolved DOS path with the extended-length prefix.
  // The approval stores a regular absolute DOS path for the native launcher.
  return /^\\\\\?\\[a-z]:\\/i.test(resolved) ? resolved.slice(4) : resolved
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino !== 0n && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

/** Check and hash the bytes of one stable, local executable through the same open file. */
export async function inspectWindowsDirectExecutable(
  path: string, provider: WindowsDirectProvider, onRefusal?: (check: string) => void,
): Promise<WindowsDirectFingerprint | undefined> {
  let check = 'local executable path'
  try {
    if (process.platform !== 'win32' || !isWindowsDirectExecutablePath(path, provider)) return
    check = 'fixed drive'
    if (!await isWindowsDirectFixedDrive(path)) return
    check = 'canonical file path'
    const executable = windowsDosPath(await realpath(path))
    if (!isWindowsDirectExecutablePath(executable, provider) ||
        win32.parse(executable).root.toLowerCase() !== win32.parse(path).root.toLowerCase()) return
    if (!(await lstat(executable)).isFile()) return
    const file = await open(executable, 'r')
    try {
      // Path stats and handle stats can report different volume IDs on Windows.
      // Compare only handle stats, retaining the original handle through reopen.
      check = 'opened file metadata'
      const before = await file.stat({ bigint: true })
      if (!before.isFile() || before.size < 88n || before.size > BigInt(MAX_EXE_BYTES)) return
      const byteLength = Number(before.size)
      check = 'PE header'
      const dos = Buffer.alloc(64)
      if ((await file.read(dos, 0, dos.length, 0)).bytesRead !== dos.length || dos.toString('ascii', 0, 2) !== 'MZ') return
      const offset = dos.readUInt32LE(60)
      if (offset < 64 || offset > Math.min(1024 * 1024, byteLength - 24)) return
      const pe = Buffer.alloc(24)
      if ((await file.read(pe, 0, pe.length, offset)).bytesRead !== pe.length || pe.readUInt32LE(0) !== 0x4550) return
      check = 'PE architecture and type'
      const machine = pe.readUInt16LE(4)
      const flags = pe.readUInt16LE(22)
      if (machine !== (process.arch === 'x64' ? 0x8664 : process.arch === 'arm64' ? 0xaa64 : -1) ||
          !(flags & 0x0002) || (flags & 0x2000)) return

      check = 'held image bytes'
      const hash = createHash('sha256')
      const block = Buffer.alloc(1024 * 1024)
      let size = 0
      while (size < byteLength) {
        const { bytesRead } = await file.read(block, 0, Math.min(block.length, byteLength - size), size)
        if (!bytesRead) return
        hash.update(block.subarray(0, bytesRead))
        size += bytesRead
      }
      check = 'reopened image identity'
      const reopened = await open(executable, 'r')
      try {
        if (!sameFile(before, await reopened.stat({ bigint: true })) ||
            !sameFile(before, await file.stat({ bigint: true })) ||
            !(await lstat(executable)).isFile() || windowsDosPath(await realpath(executable)) !== executable) return
        check = ''
        return { executable, digest: hash.digest('hex') }
      } finally {
        await reopened.close()
      }
    } finally {
      await file.close()
    }
  } catch {
    return undefined
  } finally {
    if (check) onRefusal?.(check)
  }
}

interface WindowsDirectTrustStore {
  read(provider: WindowsDirectProvider): Promise<WindowsDirectApproval | undefined>
  snapshot(provider: WindowsDirectProvider): WindowsDirectApproval | undefined
  isCurrent(provider: WindowsDirectProvider, record: WindowsDirectApproval): boolean
}

let desktopTrust: WindowsDirectTrustStore | undefined

/** Embedded Electron main binds this once. Host policy must grant each operation separately. */
export function bindWindowsDirectTrustStore(store: WindowsDirectTrustStore): void {
  if (process.platform !== 'win32' || desktopTrust) throw new Error('Windows direct trust store unavailable')
  desktopTrust = store
}

export function isWindowsDirectTrustCurrent(provider: WindowsDirectProvider, record: WindowsDirectApproval): boolean {
  try {
    return isWindowsDirectApproval(record, provider) && desktopTrust?.isCurrent(provider, record) === true
  } catch {
    return false
  }
}

/** UI capability snapshot only. Admission must check the on-disk file again. */
export function readWindowsDirectApproval(provider: WindowsDirectProvider): WindowsDirectApproval | undefined {
  if (isWindowsDirectProvider(provider)) return desktopTrust?.snapshot(provider)
}

/** Synchronous host-owned revocation check for an identity captured at issuance. */
export function isWindowsDirectApprovalIdentityCurrent(provider: WindowsDirectProvider, identity: string | undefined): boolean {
  try {
    const record = readWindowsDirectApproval(provider)
    return !!record && identity === `${provider}:${record.approvalId}` && isWindowsDirectTrustCurrent(provider, record)
  } catch { return false }
}

export async function getTrustedWindowsDirectExecutable(provider: WindowsDirectProvider): Promise<WindowsDirectApproval | undefined> {
  if (!isWindowsDirectProvider(provider)) return
  try {
    const approval = await desktopTrust?.read(provider)
    if (!isWindowsDirectApproval(approval, provider)) return
    const current = await inspectWindowsDirectExecutable(approval.executable, provider)
    if (current?.executable === approval.executable && current.digest === approval.digest &&
        isWindowsDirectTrustCurrent(provider, approval)) return approval
  } catch {
    return undefined
  }
}
