/**
 * Issue #176: the main process must not register a `thumbnail:` protocol (or any other scheme) that reads
 * an arbitrary local path for the renderer. The old handler took an absolute path, had no Private check
 * and no session scope, so a locked window could still display private-session images. Session-file
 * thumbnails now come from the guarded `sessions:readFilePreview` server RPC.
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const MAIN_DIR = join(import.meta.dir, '..')

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(full))
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.(test|isolated)\.ts$/.test(entry.name)) out.push(full)
  }
  return out
}

describe('main process: no thumbnail:// protocol (#176)', () => {
  const files = sourceFiles(MAIN_DIR)

  it('scans the main-process sources', () => {
    expect(files.length).toBeGreaterThan(10)
    expect(files.some(f => f.endsWith(join('main', 'index.ts')))).toBe(true)
  })

  it('the thumbnail-protocol module is gone', () => {
    expect(existsSync(join(MAIN_DIR, 'thumbnail-protocol.ts'))).toBe(false)
  })

  it('no source registers or handles a thumbnail scheme', () => {
    const offenders: string[] = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const hits = [
        /registerSchemesAsPrivileged\s*\(\s*\[[\s\S]*?scheme\s*:\s*['"`]thumbnail['"`]/,
        /protocol\s*\.\s*(handle|register\w*Protocol|intercept\w*Protocol)\s*\(\s*['"`]thumbnail['"`]/,
        /['"`]thumbnail:\/\//,
        /registerThumbnail(Scheme|Handler)/,
      ].filter(re => re.test(text))
      if (hits.length > 0) offenders.push(relative(MAIN_DIR, file))
    }
    expect(offenders).toEqual([])
  })
})
