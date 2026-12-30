import { expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LinkGrantStore } from '../link-grants'

it('isolates profiles sharing legacy preferences, enforces the cap, and preserves backups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'link-grants-'))
  const prefs = join(dir, 'preferences.json')
  const legacy = { allowedLinkSchemes: ['vscode'], notes: 'preserve', allowedLinkSchemeGrants: [{ serverKey: 'local', serverLabel: null, scheme: 'vscode' }] }
  writeFileSync(prefs, JSON.stringify(legacy))
  writeFileSync(`${prefs}.bak`, JSON.stringify(legacy))
  const a = new LinkGrantStore(join(dir, 'profile-a'))
  const b = new LinkGrantStore(join(dir, 'profile-b'))
  expect(a.list()).toEqual([])
  expect(b.list()).toEqual([])
  for (let i = 0; i < 100; i++) expect(a.add({ serverKey: 'local', serverLabel: null, scheme: `s${i}` })).toBe(true)
  const remote = `remote:${'a'.repeat(64)}`
  expect(a.add({ serverKey: remote, serverLabel: 'example.com:443', scheme: 'vscode' })).toBe(false)
  expect(b.add({ serverKey: remote, serverLabel: 'example.com:443', scheme: 'vscode' })).toBe(true)
  expect(b.list()).toHaveLength(1)
  expect(a.list()).toHaveLength(100)
  expect(a.revision()).toBe(0)
  a.revoke('local', 's0')
  expect(a.revision()).toBe(1)
  expect(b.revision()).toBe(0)
  expect(a.add({ serverKey: remote, serverLabel: 'example.com:443', scheme: 'vscode' })).toBe(true)
  a.clear()
  expect(a.list()).toEqual([])
  expect(b.list()).toHaveLength(1)
  expect(new LinkGrantStore(join(dir, 'profile-b')).list()).toHaveLength(1)
  expect(JSON.parse(readFileSync(prefs, 'utf8'))).toEqual(legacy)
  expect(JSON.parse(readFileSync(`${prefs}.bak`, 'utf8'))).toEqual(legacy)
}, 30_000)
