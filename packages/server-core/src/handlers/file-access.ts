import { normalize, isAbsolute, relative, sep, win32 } from 'path'
import { homedir, tmpdir } from 'os'
import { realpathSync } from 'node:fs'
import { isAgentReadOfProtectedPath } from '@craft-agent/shared/agent/core/current-protected-paths'
import { isAmbiguousWindowsReadPath, resolveThroughExistingAncestor } from '@craft-agent/shared/agent/core/protected-paths'
import { PROTECTED_READ_DENIED, withVerifiedReadFile, type VerifiedReadFile } from '@craft-agent/shared/agent/core/verified-read'

export function assertLocalReadPath(filePath: string): void {
  const expanded = filePath.replace(/^~(?=[\\/]|$)/, () => homedir())
  if ([filePath, expanded, win32.normalize(filePath), win32.normalize(expanded)].some(path => /^[\\/]{2}/.test(path))) {
    throw new Error(PROTECTED_READ_DENIED)
  }
}

function absoluteReadPath(filePath: string, allowSelectedNetworkPath = false): string {
  if (!allowSelectedNetworkPath) assertLocalReadPath(filePath)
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
  if (isAgentReadOfProtectedPath(absolute) || isAgentReadOfProtectedPath(real)) throw new Error(PROTECTED_READ_DENIED)
  checkAllowedFilePath(real, additionalAllowedDirs)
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
  return withVerifiedReadFile(absoluteReadPath(filePath, additionalAllowedDirs === null), consume, {
    checkPath: additionalAllowedDirs === null ? undefined : path => checkAllowedFilePath(path, additionalAllowedDirs),
    authorize,
  })
}
