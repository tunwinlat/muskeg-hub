import { describe, it, expect, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const SCRIPT = join(import.meta.dir, '..', 'check-raw-sends.sh')
const dirs: string[] = []

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'raw-sends-'))
  dirs.push(root)
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, body)
  }
  return root
}

function run(dir: string) {
  const r = Bun.spawnSync(['bash', SCRIPT, dir], { stdout: 'pipe', stderr: 'pipe' })
  return { code: r.exitCode, out: r.stdout.toString() }
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const SEND = "w.webContents.send('x')\n"

describe('check-raw-sends.sh', () => {
  it('passes when raw sends are only in approved files', () => {
    const root = fixture({
      'window-manager.ts': SEND,
      'browser-pane-manager.ts': SEND,
      'menu.ts': SEND,
      'renderer-transport/host.ts': SEND,
      'handlers/ok.ts': 'export const a = 1\n',
    })
    expect(run(root).code).toBe(0)
  })

  it('fails and names a raw send in an unapproved file', () => {
    const root = fixture({ 'handlers/bad.ts': SEND })
    const r = run(root)
    expect(r.code).toBe(1)
    expect(r.out).toContain('handlers/bad.ts')
  })

  it('does not approve a same-named file in another directory', () => {
    const root = fixture({ 'other/host.ts': SEND, 'other/menu.ts.bak.ts': SEND })
    const r = run(root)
    expect(r.code).toBe(1)
    expect(r.out).toContain('other/host.ts')
  })
})
