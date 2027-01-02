import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markPrivatePolicyUsed, workspaceHasPrivatePolicyEvidence } from './workspace-floor'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const fixture = () => { const root = mkdtempSync(join(tmpdir(), 'private-floor-')); roots.push(root); return root }

test('the durable floor survives a failed or absent session publication', () => {
  const root = fixture()
  expect(workspaceHasPrivatePolicyEvidence(root, true)).toBe(false)
  markPrivatePolicyUsed(root)
  markPrivatePolicyUsed(root)
  expect(workspaceHasPrivatePolicyEvidence(root, true)).toBe(true)
})

test('an unloaded mode header or damaged candidate prevents PIN removal', () => {
  const root = fixture()
  const dir = join(root, 'sessions', 'unloaded'); mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.jsonl'), JSON.stringify({ id: 'unloaded', isPrivate: true, privacyMode: 'strict' }) + '\n')
  expect(workspaceHasPrivatePolicyEvidence(root, false)).toBe(true)
  writeFileSync(join(dir, 'session.jsonl'), '{ damaged\n')
  expect(workspaceHasPrivatePolicyEvidence(root, true)).toBe(true)
  expect(workspaceHasPrivatePolicyEvidence(root, false)).toBe(false)
})
