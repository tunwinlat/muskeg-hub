import type { Scope } from './delegation-recovery-authority.ts'

/** Display compatibility for decoded deferred sidecars. Apply current privacy rules before display. */
export function legacyDeferredDisplayBodies(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

export type LegacyPendingMigrationCandidate = {
  scope: Scope
  outcome: 'delivered' | 'failed' | 'stopped'
  disposition: 'ambiguous-held-retriable'
}

type RuntimeBindingLookup = {
  lookup(workspace: string, parent: string, child: string): Scope
}

/**
 * Server lifecycle only. Supply the independently registered runtime scope and
 * the current child completion snapshot after checking ownership and liveness.
 * A legacy header alone cannot establish either. The outcome describes child
 * completion only. Prior delivery is unknown even when legacy projections exist.
 *
 * Revalidate scope and eligibility at the protected write. Stamp at most one
 * ambiguous migration per lifetime before replay, with a server-minted ID,
 * without automatic dispatch or a delivery acknowledgement.
 */
export function legacyPendingMigrationCandidate(
  bindings: RuntimeBindingLookup,
  scope: Scope,
  pending: Readonly<{ reportPending?: unknown; status?: unknown }>,
): LegacyPendingMigrationCandidate | undefined {
  const { reportPending, status } = pending
  if (reportPending !== true || (status !== 'delivered' && status !== 'failed' && status !== 'stopped')) return undefined

  const bound = bindings.lookup(scope.workspace, scope.parent, scope.child)
  if (bound.workspace !== scope.workspace || bound.parent !== scope.parent || bound.child !== scope.child
    || bound.lifetime !== scope.lifetime) {
    throw new Error('Legacy recovery binding mismatch')
  }
  return {
    scope: { workspace: bound.workspace, parent: bound.parent, child: bound.child, lifetime: bound.lifetime },
    outcome: status,
    disposition: 'ambiguous-held-retriable',
  }
}
