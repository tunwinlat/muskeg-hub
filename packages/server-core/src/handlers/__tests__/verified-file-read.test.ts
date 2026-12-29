import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withValidatedFile } from '../utils'

describe('verified file reads', () => {
  let root: string
  let config: string
  let project: string
  let file: string
  let previousConfig: string | undefined

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'verified-read-')))
    config = join(root, 'instance')
    project = join(root, 'project')
    file = join(project, 'config.json')
    mkdirSync(config)
    mkdirSync(project)
    writeFileSync(join(config, 'config.json'), '{"fixture":"private"}')
    writeFileSync(file, '{"fixture":"public"}')
    previousConfig = process.env.CRAFT_CONFIG_DIR
    process.env.CRAFT_CONFIG_DIR = config
  })

  afterEach(() => {
    if (previousConfig === undefined) delete process.env.CRAFT_CONFIG_DIR
    else process.env.CRAFT_CONFIG_DIR = previousConfig
    rmSync(root, { recursive: true, force: true })
  })

  const contents = ({ handle }: { handle: { readFile(encoding: 'utf-8'): Promise<string> } }) => handle.readFile('utf-8')

  test('reads a regular file and a stable symlink to an allowed file', async () => {
    const alias = join(root, 'allowed.json')
    symlinkSync(file, alias, 'file')
    await expect(withValidatedFile(file, [], contents)).resolves.toBe('{"fixture":"public"}')
    await expect(withValidatedFile(alias, [], contents)).resolves.toBe('{"fixture":"public"}')
  })

  test('does not consume a leaf replaced while authorization waits', async () => {
    let consumed = false
    await expect(withValidatedFile(file, [], () => { consumed = true }, async () => {
      renameSync(file, join(project, 'original.json'))
      symlinkSync(join(config, 'config.json'), file, 'file')
    })).rejects.toThrow('Access denied')
    expect(consumed).toBe(false)
  })

  test('does not consume a file when a parent is replaced while authorization waits', async () => {
    let consumed = false
    await expect(withValidatedFile(file, [], () => { consumed = true }, async () => {
      renameSync(project, join(root, 'original-project'))
      symlinkSync(config, project, 'junction')
    })).rejects.toThrow('Access denied')
    expect(consumed).toBe(false)
  })

  test('refuses a hardlink to a protected file, also on the unrestricted draft path', async () => {
    const secretAlias = join(project, 'alias.json')
    linkSync(join(config, 'config.json'), secretAlias)
    await expect(withValidatedFile(secretAlias, [], contents)).rejects.toThrow('hard link to a protected file')
    await expect(withValidatedFile(secretAlias, null, contents)).rejects.toThrow('hard link to a protected file')
  })

  test('allows an ordinary file that has other links (package managers hardlink node_modules)', async () => {
    const publicAlias = join(project, 'public-copy.json')
    linkSync(file, publicAlias)
    await expect(withValidatedFile(file, [], contents)).resolves.toBe('{"fixture":"public"}')
    await expect(withValidatedFile(publicAlias, null, contents)).resolves.toBe('{"fixture":"public"}')
  })

  test('denies session persistence sidecars at the common attachment read boundary', async () => {
    const session = join(project, 'sessions', 'fixture')
    mkdirSync(session, { recursive: true })
    writeFileSync(join(session, 'session.jsonl'), '{"id":"fixture"}\n')
    const retained = join(session, 'session.jsonl.corrupt-123-write')
    const alias = join(project, 'alias.txt')
    writeFileSync(retained, 'synthetic private transcript')
    symlinkSync(retained, alias, 'file')
    await expect(withValidatedFile(retained, [project], contents)).rejects.toThrow('File not found')
    await expect(withValidatedFile(alias, null, contents)).rejects.toThrow('File not found')
    for (const name of ['session.jsonl.team-wait', 'session.jsonl.team-wait.123.abcdef.tmp']) {
      const wait = join(session, name)
      writeFileSync(wait, 'internal wait membership')
      await expect(withValidatedFile(wait, [project], contents)).rejects.toThrow('File not found')
    }
    const waitAlias = join(project, 'wait-alias.txt')
    symlinkSync(join(session, 'session.jsonl.team-wait'), waitAlias, 'file')
    await expect(withValidatedFile(waitAlias, null, contents)).rejects.toThrow('File not found')
  })

  test('denies artifacts next to an unreadable session header with recovery evidence', async () => {
    const session = join(project, 'sessions', 'fixture')
    const attachment = join(session, 'attachments', 'fixture.txt')
    mkdirSync(join(session, 'attachments'), { recursive: true })
    writeFileSync(attachment, 'synthetic attachment')
    writeFileSync(join(session, 'session.jsonl.corrupt-123'), '{"id":"fixture","isPrivate":true}\n')
    await expect(withValidatedFile(attachment, [project], contents)).rejects.toThrow('File not found')
    writeFileSync(join(session, 'session.jsonl'), '{"id":"fixture"}\n')
    await expect(withValidatedFile(attachment, [project], contents)).resolves.toBe('synthetic attachment')
  })
})
