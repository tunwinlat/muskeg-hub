import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { nativeWorkingDirectory } from './native-working-directory'

test('accepts configured roots and descendants, including a linked project', () => {
  const base = mkdtempSync(join(tmpdir(), 'native-cwd-'))
  const workspace = join(base, 'workspace')
  const project = join(base, 'project')
  const nested = join(project, 'nested')
  mkdirSync(workspace)
  mkdirSync(project)
  mkdirSync(nested)
  expect(nativeWorkingDirectory(workspace, [workspace])).toBe(workspace)
  expect(nativeWorkingDirectory(nested, [workspace, project])).toBe(nested)
})

test('rejects outside paths, symlink escapes, missing roots and unresolved paths', () => {
  const base = mkdtempSync(join(tmpdir(), 'native-cwd-'))
  const root = join(base, 'workspace')
  const outside = join(base, 'workspace-other')
  mkdirSync(root)
  mkdirSync(outside)
  symlinkSync(outside, join(root, 'escape'))
  writeFileSync(join(root, 'file'), '')
  for (const [path, roots] of [
    [outside, [root]], [join(root, 'escape'), [root]], [root, []],
    [join(root, 'absent'), [root]], [join(root, 'file'), [root]], [root, [join(base, 'missing')]],
    ['relative', [root]],
  ] as const) expect(() => nativeWorkingDirectory(path, roots)).toThrow()
})
