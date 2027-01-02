import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertChildPath, assertLocalAttachment, main } from './windows-standalone-provider-smoke.mjs'

test('requires one matching local workspace and a confirmed local attachment', () => {
  const ws = [{ id: 'one' }]
  const selected = { workspaceId: 'one', remoteServer: null }
  assert.doesNotThrow(() => assertLocalAttachment(ws, selected, 'one'))
  for (const [list, attachment] of [
    [[], selected], [[...ws, ...ws], selected], [[{ id: 'one', remoteServer: {} }], selected],
    [[...ws, { id: 'other', remoteServer: {} }], selected], [ws, { workspaceId: 'other', remoteServer: null }],
    [ws, { workspaceId: 'one' }], [ws, { workspaceId: 'one', remoteServer: {} }],
  ]) assert.throws(() => assertLocalAttachment(list, attachment, 'one'))
})

test('workspace must be a strict descendant, including on Windows', () => {
  assert.doesNotThrow(() => assertChildPath('C:\\test home', 'C:\\test home\\workspaces\\one', path.win32))
  for (const candidate of ['C:\\test home', 'C:\\test home-other\\one', 'C:\\outside', 'D:\\other']) {
    assert.throws(() => assertChildPath('C:\\test home', candidate, path.win32))
  }
})

test('invalid invocation fails before contacting an app', async () => {
  await assert.rejects(main(['9337', 'invalid', 'home', 'seed', 'receipt']), /usage/)
  await assert.rejects(main(['80', 'turn', 'home', 'seed', 'receipt']), /usage/)
})

test('verify rejects malformed workspace IDs before contacting an app', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'standalone-provider-'))
  try {
    const seed = path.join(home, 'seed.json')
    const receipt = path.join(home, 'receipt.json')
    for (const id of [undefined, '', 42, { id: 'workspace' }]) {
      await writeFile(seed, JSON.stringify({ workspace: { id, rootPath: home } }))
      await assert.rejects(main(['9337', 'verify', home, seed, receipt]), /Seed lacks a workspace ID or root/)
    }
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
