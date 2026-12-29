import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

/** Resolve a native subprocess cwd only within explicitly configured host directories. */
export function nativeWorkingDirectory(candidate: string | undefined, configuredRoots: readonly (string | undefined)[]): string {
  const roots = configuredRoots.filter((value): value is string => !!value)
  if (!candidate || !isAbsolute(candidate) || roots.length === 0) throw new Error('Native agent working directory is not configured.')
  try {
    const canonicalRoots = roots.map(root => {
      if (!isAbsolute(root)) throw new Error('Invalid root')
      const canonical = realpathSync(root)
      if (!statSync(canonical).isDirectory()) throw new Error('Invalid root')
      return canonical
    })
    const canonical = realpathSync(candidate)
    if (!statSync(canonical).isDirectory()) throw new Error('Invalid directory')
    if (!canonicalRoots.some(root => {
      const path = relative(root, canonical)
      return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
    })) throw new Error('Outside configured root')
    return canonical
  } catch {
    throw new Error('Native agent working directory must be within a configured workspace or project directory.')
  }
}
