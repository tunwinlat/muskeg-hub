import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, linkSync, renameSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StoredMessage } from '@craft-agent/core/types'
import { assertBranchDestination, branchFileReferences, copyBranchFiles } from './branch-files'
import { PendingBranchFiles } from './pending-branch-files'
import { assertPathReadable, lockedFoldersFor, isInsideAnyFolder, canonicalPath, PrivateUnlockStore } from './private-access'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'branch-files-'))
  const source = join(root, 'source')
  const branch = join(root, 'branch')
  for (const dir of [join(source, 'attachments'), join(source, 'data', 'media'), join(branch, 'attachments'), join(branch, 'data')]) mkdirSync(dir, { recursive: true })
  return { root, source, branch }
}

function message(content: string, attachment?: string): StoredMessage {
  return { id: 'a', type: 'user', content, attachments: attachment ? [{ id: 'b', type: 'image', name: 'image', mimeType: 'image/png', size: 3, storedPath: attachment }] : undefined }
}

describe('branch files', () => {
  test('extracts renderer Markdown code blocks, including tildes and block quotes, but not examples inside code', () => {
    const text = [
      '~~~image-preview', '{"src":"tilde"}', '~~~',
      '> ```pdf-preview', '> {"src":"quoted"}', '> ```',
      '````markdown', '```image-preview', '{"src":"example"}', '```', '````',
    ].join('\n')
    expect(branchFileReferences([message(text)]).sort()).toEqual(['quoted', 'tilde'])
  })
  test('copies only files referenced by copied history and preserves source bytes', async () => {
    const { source, branch } = fixture()
    const image = join(source, 'data', 'media', 'image.png')
    const pasted = join(source, 'attachments', 'pasted.png')
    writeFileSync(image, 'image')
    writeFileSync(pasted, 'pasted')
    writeFileSync(join(source, 'attachments', 'unrelated.png'), 'unrelated')
    const copied = message('', pasted)
    copied.toolResult = `\`\`\`image-preview\n${JSON.stringify({ items: [{ src: image }] })}\n\`\`\``
    await copyBranchFiles([copied], source, branch)
    expect(readFileSync(join(branch, 'data', 'media', 'image.png'), 'utf8')).toBe('image')
    expect(readFileSync(join(branch, 'attachments', 'pasted.png'), 'utf8')).toBe('pasted')
    expect(readFileSync(pasted, 'utf8')).toBe('pasted')
    expect(existsSync(join(branch, 'attachments', 'unrelated.png'))).toBe(false)
  })

  test('ignores missing, external and malformed references', async () => {
    const { root, source, branch } = fixture()
    const external = join(root, 'other', 'attachments', 'secret')
    mkdirSync(join(root, 'other', 'attachments'), { recursive: true })
    writeFileSync(external, 'secret')
    await copyBranchFiles([message('```image-preview\ninvalid\n```', external), message('', join(source, 'attachments', 'missing'))], source, branch)
    expect(existsSync(join(branch, 'attachments', 'secret'))).toBe(false)
  })

  test('does not copy media indexes or in-progress files even when referenced', async () => {
    const { source, branch } = fixture()
    const media = join(source, 'data', 'media')
    const names = ['index.json', 'index.jsonl', '.partial-example', 'INDEX.JSON']
    for (const name of names) writeFileSync(join(media, name), 'later history')
    const content = names.map(name => `\`\`\`image-preview\n${JSON.stringify({ src: join(media, name) })}\n\`\`\``).join('\n')
    await copyBranchFiles([message(content)], source, branch)
    for (const name of names) expect(existsSync(join(branch, 'data', 'media', name))).toBe(false)
  })

  test.skipIf(process.platform === 'win32')('rejects an opened destination whose directory was replaced', async () => {
    const { branch } = fixture()
    const dir = join(branch, 'attachments')
    const target = join(dir, 'image')
    const handle = await open(target, 'wx', 0o600)
    try {
      renameSync(dir, join(branch, 'moved-attachments'))
      mkdirSync(dir)
      writeFileSync(target, 'replacement')
      await expect(assertBranchDestination(handle, target)).rejects.toThrow()
      expect(readFileSync(target, 'utf8')).toBe('replacement')
    } finally { await handle.close() }
  })

  test.skipIf(process.platform === 'win32')('rejects a directory replaced before exclusive open', async () => {
    const { branch } = fixture()
    const dir = join(branch, 'attachments')
    const before = await lstat(dir, { bigint: true })
    renameSync(dir, join(branch, 'moved-attachments'))
    mkdirSync(dir)
    const target = join(dir, 'image')
    const handle = await open(target, 'wx', 0o600)
    try {
      await expect(assertBranchDestination(handle, target, [{ path: dir, dev: before.dev, ino: before.ino }])).rejects.toThrow('directory changed')
      expect((await handle.stat()).size).toBe(0)
    } finally { await handle.close() }
  })

  test('refuses hard links', async () => {
    const { root, source, branch } = fixture()
    const external = join(root, 'outside')
    const ref = join(source, 'attachments', 'linked')
    writeFileSync(external, 'secret')
    linkSync(external, ref)
    await expect(copyBranchFiles([message('', ref)], source, branch)).rejects.toThrow()
    expect(existsSync(join(branch, 'attachments', 'linked'))).toBe(false)
  })

  test.skipIf(process.platform === 'win32')('refuses symlinks and a linked source session root', async () => {
    const { root, source, branch } = fixture()
    const external = join(root, 'outside')
    const ref = join(source, 'attachments', 'linked')
    writeFileSync(external, 'secret')
    symlinkSync(external, ref)
    await expect(copyBranchFiles([message('', ref)], source, branch)).rejects.toThrow()
    const alias = join(root, 'alias')
    symlinkSync(source, alias, 'dir')
    await expect(copyBranchFiles([], alias, branch)).rejects.toThrow()
  })

  test.skipIf(process.platform === 'win32')('refuses a linked destination directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'branch-target-link-'))
    const source = join(root, 'source')
    const branch = join(root, 'branch')
    const outside = join(root, 'outside')
    for (const dir of [join(source, 'attachments'), branch, outside]) mkdirSync(dir, { recursive: true })
    const ref = join(source, 'attachments', 'image')
    writeFileSync(ref, 'source')
    symlinkSync(outside, join(branch, 'attachments'), 'dir')
    await expect(copyBranchFiles([message('', ref)], source, branch)).rejects.toThrow()
    expect(existsSync(join(outside, 'image'))).toBe(false)
  })

  test('reports destination failures instead of treating them as missing source', async () => {
    const { source, branch } = fixture()
    const ref = join(source, 'attachments', 'image')
    writeFileSync(ref, 'source')
    writeFileSync(join(branch, 'attachments', 'image'), 'existing')
    await expect(copyBranchFiles([message('', ref)], source, branch)).rejects.toThrow()
    expect(readFileSync(join(branch, 'attachments', 'image'), 'utf8')).toBe('existing')
  })
})

test('pending files are hidden from locked and unlocked clients and survive restart', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pending-branch-'))
  const folder = join(workspace, 'sessions', 'candidate')
  mkdirSync(join(folder, 'attachments'), { recursive: true })
  const path = join(folder, 'attachments', 'image')
  const pending = new PendingBranchFiles()
  pending.register(folder)
  writeFileSync(path, 'private')
  const recovered = new PendingBranchFiles()
  recovered.recover(workspace)
  const source = { waitForSessionsLoaded: async () => {}, getSessions: () => [], getPendingBranchFolders: () => recovered.list() }
  const store = new PrivateUnlockStore()
  store.unlock('unlocked', 'workspace')
  for (const clientId of ['locked', 'unlocked']) {
    await expect(assertPathReadable({ clientId }, path, source, store)).rejects.toThrow('PRIVATE_LOCKED')
    expect(isInsideAnyFolder(canonicalPath(path), await lockedFoldersFor({ clientId }, source, store))).toBe(true)
  }
  recovered.publish(folder)
  await expect(assertPathReadable({ clientId: 'unlocked' }, path, source, store)).resolves.toBeUndefined()
})
