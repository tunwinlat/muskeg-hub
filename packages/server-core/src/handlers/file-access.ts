import { basename, normalize, isAbsolute, relative, sep, win32 } from 'path'
import { homedir, tmpdir } from 'os'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { currentProtectedReadPaths } from '@craft-agent/shared/agent/core/current-protected-paths'
import { isAmbiguousWindowsReadPath, isProtectedReadPath, resolveThroughExistingAncestor } from '@craft-agent/shared/agent/core/protected-paths'
import { PROTECTED_READ_DENIED, withVerifiedReadFile, type VerifiedReadFile } from '@craft-agent/shared/agent/core/verified-read'
import { isSessionRecoverySidecar, isSessionTeamWaitSidecar, readSessionHeader } from '@craft-agent/shared/sessions'

export function assertLocalReadPath(filePath: string): void {
  const expanded = filePath.replace(/^~(?=[\\/]|$)/, () => homedir())
  if ([filePath, expanded, win32.normalize(filePath), win32.normalize(expanded)].some(path => /^[\\/]{2}/.test(path))) {
    throw new Error(PROTECTED_READ_DENIED)
  }
}

function absoluteReadPath(filePath: string): string {
  assertLocalReadPath(filePath)
  const expanded = filePath.replace(/^~(?=[\\/]|$)/, () => homedir())
  if (process.platform === 'win32' && isAmbiguousWindowsReadPath(expanded)) {
    throw new Error(PROTECTED_READ_DENIED)
  }
  if (!isAbsolute(expanded)) throw new Error('Only absolute file paths are allowed')
  return expanded
}

function nativePathOrLiteral(path: string): string {
  try {
    return realpathSync.native(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // Resolve the existing parent of a missing leaf so containment compares canonical paths.
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return resolveThroughExistingAncestor(path)
    }
    return normalize(path)
  }
}

export function isSessionSidecarPath(path: string): boolean {
  const parts = normalize(path).toLowerCase().split(sep)
  return parts.some((part, index) => part === 'sessions' && (isSessionRecoverySidecar(parts[index + 2] ?? '')
    || isSessionTeamWaitSidecar(parts[index + 2] ?? '')))
}

/** Recovery artifacts and files around an unreadable session header stay inside the recovery flow. */
export function assertSessionArtifactReadable(path: string): void {
  const missing = () => Object.assign(new Error('File not found'), { code: 'ENOENT' })
  if (isSessionSidecarPath(path)) throw missing()
  const parts = normalize(path).split(sep)
  for (let index = 0; index + 2 < parts.length; index++) {
    if (parts[index]?.toLowerCase() !== 'sessions') continue
    const dir = parts.slice(0, index + 2).join(sep)
    let names: string[]
    try { names = readdirSync(dir) } catch { continue }
    if (!names.some(name => isSessionRecoverySidecar(name.toLowerCase()))) continue
    const main = dir + sep + 'session.jsonl'
    try {
      if (lstatSync(main).isFile() && readSessionHeader(main)?.id === basename(dir)) continue
    } catch { /* missing or unreadable canonical header */ }
    throw missing()
  }
}

function checkAllowedFilePath(path: string, additionalAllowedDirs?: string[]): void {
  const allowedDirs = [homedir(), tmpdir(), ...(additionalAllowedDirs ?? [])].filter(Boolean)
  const isAllowed = allowedDirs.some(dir => {
    const rel = relative(nativePathOrLiteral(dir), path)
    return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  })
  if (!isAllowed) throw new Error('Access denied: file path is outside allowed directories')

  const sensitivePatterns = [
    /\.ssh[\\/]/i,
    /\.gnupg[\\/]/i,
    /\.aws[\\/]credentials/i,
    /\.env$/i,
    /\.env\./i,
    /credentials\.json$/i,
    /secrets?\./i,
    /\.pem$/i,
    /\.key$/i,
  ]
  if (sensitivePatterns.some(pattern => pattern.test(path))) throw new Error(PROTECTED_READ_DENIED)
}

/** Validate a path for callers that need a pathname, including paths that do not exist yet. */
export async function validateFilePath(filePath: string, additionalAllowedDirs?: string[]): Promise<string> {
  const absolute = absoluteReadPath(filePath)
  const real = nativePathOrLiteral(absolute)
  const protectedPaths = currentProtectedReadPaths()
  if (isProtectedReadPath(absolute, protectedPaths) || (real !== absolute && isProtectedReadPath(real, protectedPaths))) {
    throw new Error(PROTECTED_READ_DENIED)
  }
  checkAllowedFilePath(real, additionalAllowedDirs)
  assertSessionArtifactReadable(absolute)
  if (real !== absolute) assertSessionArtifactReadable(real)
  return real
}

/**
 * Read only from the validated handle. A null directory list is for user-selected draft
 * attachments, which may live outside the usual directories but still exclude app secrets.
 */
export async function withValidatedFile<T>(
  filePath: string,
  additionalAllowedDirs: string[] | null,
  consume: (file: VerifiedReadFile) => T | Promise<T>,
  authorize?: (path: string) => Promise<void>,
): Promise<T> {
  const absolute = absoluteReadPath(filePath)
  return withVerifiedReadFile(absolute, consume, {
    checkPath: path => {
      if (additionalAllowedDirs !== null) checkAllowedFilePath(path, additionalAllowedDirs)
      assertSessionArtifactReadable(path)
      if (path !== absolute) assertSessionArtifactReadable(absolute)
    },
    authorize,
  })
}
