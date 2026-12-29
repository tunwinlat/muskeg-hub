import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DelegationRecoveryBindings, emptyBindingState } from './delegation-recovery-bindings'

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'binding-'))
  mkdirSync(join(root, 'sessions'))
  mkdirSync(join(root, 'sessions', 'parent'))
  mkdirSync(join(root, 'sessions', 'child'))
  let state = emptyBindingState()
  const binding = new DelegationRecoveryBindings({ read: () => structuredClone(state), replace: update => { state = update(structuredClone(state)) } })
  return { root, binding }
}
describe.skipIf(process.platform !== 'linux')('trusted delegation bindings', () => {
  test('requires registration and refuses lifetime or child rebinding', () => {
    const { root, binding } = fixture()
    expect(() => binding.lookup(root, 'parent', 'child')).toThrow()
    binding.register(root, 'parent', 'child', 'lifetime')
    expect(binding.lookup(root, 'parent', 'child').lifetime).toBe('lifetime')
    expect(() => binding.register(root, 'parent', 'child', 'other')).toThrow()
    mkdirSync(join(root, 'sessions', 'other'))
    expect(() => binding.register(root, 'parent', 'other', 'lifetime')).toThrow()
    expect(() => binding.lookup(root, 'other', 'child')).toThrow()
  })
  test('holds on directory replacement or symlink escape', () => {
    const { root, binding } = fixture()
    binding.register(root, 'parent', 'child', 'lifetime')
    renameSync(join(root, 'sessions', 'child'), join(root, 'sessions', 'old'))
    mkdirSync(join(root, 'sessions', 'child'))
    expect(() => binding.lookup(root, 'parent', 'child')).toThrow()
    symlinkSync(join(root, 'sessions', 'old'), join(root, 'sessions', 'link'))
    expect(() => binding.register(root, 'parent', 'link', 'new')).toThrow()
    expect(() => binding.register(root, 'parent', '../old', 'new')).toThrow()
  })
})
