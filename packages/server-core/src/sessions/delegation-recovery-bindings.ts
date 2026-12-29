// Server lifecycle only. Never populate these bindings from session headers or transcripts.
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { getSessionPath } from '@craft-agent/shared/sessions/storage'

export type DirectoryIdentity = { path: string; dev: string; ino: string; birth: string }
export type Binding = { registrationId?: string; revoked?: true; workspace: DirectoryIdentity; parent: DirectoryIdentity; child: DirectoryIdentity; parentId: string; childId: string; lifetime: string }
export type BindingState = { version: 1; bindings: Binding[] }
export interface BindingStore { read(): BindingState; replace(update: (state: BindingState) => BindingState): void }
export const emptyBindingState = (): BindingState => ({ version: 1, bindings: [] })

function identity(path: string): DirectoryIdentity {
  if (process.platform !== 'linux' || !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error('Unverifiable directory')
  const s = lstatSync(path, { bigint: true })
  if (!s.isDirectory() || s.birthtimeNs <= 0n || s.ino <= 0n) throw new Error('Unverifiable directory identity')
  return { path, dev: String(s.dev), ino: String(s.ino), birth: String(s.birthtimeNs) }
}
function same(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return a.path === b.path && a.dev === b.dev && a.ino === b.ino && a.birth === b.birth
}
function id(value: string): boolean { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value) }
function checked(workspace: string, parentId: string, childId: string, lifetime: string): Binding {
  if (![parentId, childId, lifetime].every(id) || parentId === childId) throw new Error('Invalid binding identifiers')
  const root = identity(workspace)
  // Session directories must be immediate children of the canonical sessions directory.
  const sessions = identity(join(root.path, 'sessions'))
  return { workspace: root, parent: identity(getSessionPath(root.path, parentId)), child: identity(getSessionPath(root.path, childId)), parentId, childId, lifetime }
}

export class DelegationRecoveryBindings {
  constructor(private readonly store: BindingStore) {}
  // Only call at server-owned creation after both directories exist. No adoption/rebinding.
  register(workspace: string, parentId: string, childId: string, lifetime: string, registrationId?: string): void {
    const candidate = checked(workspace, parentId, childId, lifetime)
    if (registrationId !== undefined) candidate.registrationId = registrationId
    this.store.replace(state => {
      if (state.version !== 1 || !Array.isArray(state.bindings)) throw new Error('Invalid binding state')
      if (state.bindings.some(b => b.lifetime === lifetime || (b.workspace.path === workspace && b.childId === childId))) throw new Error('Binding already exists')
      // Recheck inside the transaction, before persisting the captured identity.
      const current = checked(workspace, parentId, childId, lifetime)
      if (!same(candidate.workspace, current.workspace) || !same(candidate.parent, current.parent) || !same(candidate.child, current.child)) throw new Error('Directory identity changed')
      return { version: 1, bindings: [...state.bindings, candidate] }
    })
  }
  lookup(workspace: string, parentId: string, childId: string): Binding {
    const state = this.store.read()
    if (state.version !== 1 || !Array.isArray(state.bindings)) throw new Error('Invalid binding state')
    const matches = state.bindings.filter(b => b.workspace.path === workspace && b.parentId === parentId && b.childId === childId)
    if (matches.length !== 1) throw new Error('Unknown or ambiguous binding')
    const binding = matches[0]!
    if (binding.revoked) throw new Error('Workspace registration revoked')
    const current = checked(workspace, parentId, childId, binding.lifetime)
    if (!same(binding.workspace, current.workspace) || !same(binding.parent, current.parent) || !same(binding.child, current.child)) throw new Error('Directory identity changed')
    return structuredClone(binding)
  }
}
