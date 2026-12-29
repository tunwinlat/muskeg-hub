import { posix } from 'node:path'
import type { CompositeRecoveryState } from './delegation-recovery-coordinator.ts'
import { parseDispatchLedger } from './delegation-recovery-dispatch.ts'

const CHARGE_LIMIT = 5
const RECORD_LIMIT = 10_000

function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid composite recovery state')
}

function record(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value))
  const prototype = Object.getPrototypeOf(value)
  requireValid(prototype === Object.prototype || prototype === null)
  const keys = Reflect.ownKeys(value)
  requireValid(required.every(key => Object.hasOwn(value, key)))
  requireValid(keys.every(key => typeof key === 'string'
    && (required.includes(key) || optional.includes(key))
    && Object.getOwnPropertyDescriptor(value, key)?.enumerable
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key)!, 'value')))
  return value as Record<string, unknown>
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function bindingId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value)
}

function authorityId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
}

function directoryPath(value: unknown): string {
  const directory = record(value, ['path', 'dev', 'ino', 'birth'])
  const { path, dev, ino, birth } = directory
  requireValid(typeof path === 'string' && path.startsWith('/') && !path.includes('\0') && posix.resolve(path) === path)
  requireValid(typeof dev === 'string' && /^(0|[1-9][0-9]*)$/.test(dev))
  requireValid(typeof ino === 'string' && /^[1-9][0-9]*$/.test(ino))
  requireValid(typeof birth === 'string' && /^[1-9][0-9]*$/.test(birth))
  return path
}

function validateLifetime(value: unknown, cardIds: Set<string>, captureOrders: Set<number>, lastCaptureOrder: number): { scope: Record<string, unknown>; active: number } {
  const lifetime = record(value, ['scope', 'sequence', 'generation', 'charges', 'outcomes'], ['retiredThrough', 'activeRun', 'kind', 'legacyEligible'])
  const scope = record(lifetime.scope, ['workspace', 'parent', 'child', 'lifetime'])
  const { sequence, generation, charges, outcomes } = lifetime
  requireValid(lifetime.kind === undefined || lifetime.kind === 'member' || lifetime.kind === 'worker')
  requireValid(lifetime.legacyEligible === undefined || (lifetime.legacyEligible === true && lifetime.kind === 'member'))
  const chargeLimit = lifetime.kind === 'worker' ? 1 : CHARGE_LIMIT
  if (lifetime.kind === 'worker') requireValid(generation === 0)
  const fence = lifetime.retiredThrough === undefined ? 0 : lifetime.retiredThrough
  requireValid(count(sequence) && count(generation) && count(charges) && charges <= chargeLimit)
  requireValid(count(fence) && fence <= sequence && Array.isArray(outcomes) && outcomes.length === sequence - fence)
  requireValid(outcomes.length <= RECORD_LIMIT)
  if (lifetime.activeRun !== undefined) {
    const run = record(lifetime.activeRun, ['id', 'sequence'])
    requireValid(authorityId(run.id) && count(run.sequence) && (run.sequence === sequence + 1 || run.sequence === sequence))
    if (run.sequence === sequence) requireValid(outcomes.some(value => (value as { id?: unknown; sequence?: unknown }).id === run.id && (value as { sequence?: unknown }).sequence === sequence))
    else requireValid(!outcomes.some(value => (value as { id?: unknown }).id === run.id))
  }
  const outcomeIds = new Set<string>()
  const generationCharges = new Map<number, number>()
  const capHolds = new Set<number>()
  let previousGeneration = 0
  let previousOrder = 0
  let firstGeneration = generation
  for (const [index, value] of outcomes.entries()) {
    const outcome = record(value, ['id', 'sequence', 'body', 'generation', 'decision', 'charged', 'acknowledged'],
      ['cardId', 'waitReason', 'dispatchBatch', 'captureOrder', 'manualRecovery', 'parentWaitToken', 'bodyRetired', 'legacyUnreviewed'])
    const { id, body, decision, charged, acknowledged, cardId, waitReason, dispatchBatch } = outcome
    const capturedGeneration = outcome.generation
    requireValid(authorityId(id) && !outcomeIds.has(id) && typeof body === 'string')
    requireValid(outcome.sequence === fence + index + 1)
    requireValid(count(capturedGeneration) && capturedGeneration >= previousGeneration && capturedGeneration <= generation)
    requireValid(typeof acknowledged === 'boolean')
    requireValid(outcome.parentWaitToken === undefined || authorityId(outcome.parentWaitToken))
    if (outcome.captureOrder !== undefined) {
      const order = outcome.captureOrder
      requireValid(count(order) && order > previousOrder && order <= lastCaptureOrder && !captureOrders.has(order))
      captureOrders.add(order)
      previousOrder = order
    }
    outcomeIds.add(id)
    if (index === 0) firstGeneration = capturedGeneration
    previousGeneration = capturedGeneration

    if (decision === 'pending') {
      requireValid(!acknowledged && capturedGeneration === generation && waitReason === undefined)
    } else if (decision === 'admitted') {
      requireValid(waitReason === undefined)
    } else {
      requireValid(decision === 'held')
      requireValid(waitReason === undefined || waitReason === 'queue' || waitReason === 'cap'
        || (waitReason === 'generation' && capturedGeneration < generation))
      if (waitReason === 'cap') capHolds.add(capturedGeneration)
    }
    // The format stores batch membership on each admitted outcome and allows
    // acknowledgement to precede retirement or occur without a batch.
    requireValid(dispatchBatch === undefined || (decision === 'admitted' && authorityId(dispatchBatch)))
    requireValid(outcome.manualRecovery === undefined || (outcome.manualRecovery === true && acknowledged === true
      && decision === 'admitted' && authorityId(dispatchBatch)))
    requireValid(outcome.legacyUnreviewed === undefined || (outcome.legacyUnreviewed === true && lifetime.legacyEligible === true
      && outcome.sequence === 1 && decision === 'held' && charged === false))
    requireValid(outcome.bodyRetired === undefined || (outcome.bodyRetired === true && decision === 'held' && acknowledged === true
      && outcome.manualRecovery === undefined && outcome.legacyUnreviewed === undefined && outcome.captureOrder !== undefined))
    const needsCard = decision === 'admitted' || waitReason === 'queue'
    requireValid(charged === needsCard)
    if (needsCard) {
      requireValid(authorityId(cardId) && !cardIds.has(cardId))
      cardIds.add(cardId)
      const used = (generationCharges.get(capturedGeneration) ?? 0) + 1
      requireValid(used <= chargeLimit)
      generationCharges.set(capturedGeneration, used)
    } else {
      requireValid(cardId === undefined)
    }
  }
  const visibleCharges = generationCharges.get(generation) ?? 0
  requireValid(charges >= visibleCharges)
  let requiredRetiredCharges = charges - visibleCharges
  requireValid(firstGeneration === generation || requiredRetiredCharges === 0)
  for (const heldGeneration of capHolds) {
    // Unversioned prototype lifetimes used a cap of three. Preserve those
    // decisions while allowing subsequent admissions under the member policy.
    const historicalCap = lifetime.kind === undefined ? 3 : chargeLimit
    if (heldGeneration === generation) {
      requireValid(charges >= historicalCap)
    } else {
      const missingCharges = Math.max(0, historicalCap - (generationCharges.get(heldGeneration) ?? 0))
      requireValid(heldGeneration === firstGeneration || missingCharges === 0)
      requiredRetiredCharges += missingCharges
    }
  }
  requireValid(requiredRetiredCharges <= fence)
  return { scope, active: outcomes.length }
}

/** Parse a version 1 persistence snapshot and return a detached, validated copy. */
export function parseCompositeRecoveryState(value: unknown): CompositeRecoveryState {
  const state = record(value, ['version', 'binding', 'authority'], ['lastCaptureOrder', 'dispatchLedger', 'resets', 'pendingContinuations'])
  const binding = record(state.binding, ['version', 'bindings'])
  const authority = record(state.authority, ['version', 'lifetimes'])
  requireValid(state.version === 1 && binding.version === 1 && authority.version === 1)
  const lastCaptureOrder = state.lastCaptureOrder ?? 0
  requireValid(count(lastCaptureOrder))
  requireValid(Array.isArray(binding.bindings) && Array.isArray(authority.lifetimes))
  requireValid(binding.bindings.length === authority.lifetimes.length && binding.bindings.length <= RECORD_LIMIT)

  const scopes = new Map<string, { workspace: string; parent: string; child: string }>()
  const children = new Set<string>()
  for (const value of binding.bindings) {
    const entry = record(value, ['workspace', 'parent', 'child', 'parentId', 'childId', 'lifetime'], ['registrationId', 'revoked'])
    requireValid(entry.registrationId === undefined || authorityId(entry.registrationId))
    requireValid(entry.revoked === undefined || entry.revoked === true)
    const { parentId, childId, lifetime } = entry
    const workspace = directoryPath(entry.workspace)
    requireValid(authorityId(workspace) && bindingId(parentId) && bindingId(childId) && bindingId(lifetime))
    requireValid(parentId !== childId && !scopes.has(lifetime))
    requireValid(directoryPath(entry.parent) === posix.join(workspace, 'sessions', parentId))
    requireValid(directoryPath(entry.child) === posix.join(workspace, 'sessions', childId))
    const childKey = JSON.stringify([workspace, childId])
    requireValid(!children.has(childKey))
    children.add(childKey)
    scopes.set(lifetime, { workspace, parent: parentId, child: childId })
  }

  const cardIds = new Set<string>()
  const captureOrders = new Set<number>()
  let active = 0
  for (const value of authority.lifetimes) {
    const { scope, active: outcomes } = validateLifetime(value, cardIds, captureOrders, lastCaptureOrder)
    requireValid(typeof scope.lifetime === 'string')
    const bound = scopes.get(scope.lifetime)
    requireValid(bound && scope.workspace === bound.workspace && scope.parent === bound.parent && scope.child === bound.child)
    scopes.delete(scope.lifetime)
    active += outcomes
    requireValid(active <= RECORD_LIMIT)
  }
  requireValid(scopes.size === 0)
  const composite = value as CompositeRecoveryState
  if (state.dispatchLedger !== undefined) {
    const ledger = parseDispatchLedger(state.dispatchLedger)
    const lifetimes = new Map(composite.authority.lifetimes.map(lifetime => [lifetime.scope.lifetime, lifetime]))
    const dispatched = new Set<string>()
    for (const intent of ledger) {
      let lastOrder = 0
      for (const entry of intent.entries) {
        const lifetime = lifetimes.get(entry.scope.lifetime)
        requireValid(lifetime && lifetime.scope.workspace === entry.scope.workspace
          && lifetime.scope.parent === entry.scope.parent && lifetime.scope.child === entry.scope.child)
        if (entry.sequence <= (lifetime.retiredThrough ?? 0)) continue
        const outcome = lifetime.outcomes.find(value => value.sequence === entry.sequence)
        requireValid(outcome && outcome.id === entry.outcomeId && outcome.generation === entry.generation
          && outcome.cardId === entry.cardId && outcome.dispatchBatch === intent.batchId && outcome.decision === 'admitted'
          && count(outcome.captureOrder) && outcome.captureOrder > lastOrder)
        lastOrder = outcome.captureOrder
        dispatched.add(JSON.stringify([entry.scope.lifetime, entry.sequence]))
      }
    }
    for (const lifetime of composite.authority.lifetimes) {
      for (const outcome of lifetime.outcomes) {
        requireValid(outcome.dispatchBatch === undefined || dispatched.has(JSON.stringify([lifetime.scope.lifetime, outcome.sequence])))
      }
    }
  }
  const continuationIds = new Set<string>()
  if (state.resets !== undefined) {
    requireValid(Array.isArray(state.resets) && state.resets.length <= RECORD_LIMIT)
    for (const value of state.resets) {
      const receipt = record(value, ['workspace', 'session', 'continuationId'])
      requireValid(authorityId(receipt.workspace) && posix.isAbsolute(receipt.workspace)
        && posix.resolve(receipt.workspace) === receipt.workspace
        && bindingId(receipt.session) && authorityId(receipt.continuationId) && !continuationIds.has(receipt.continuationId))
      continuationIds.add(receipt.continuationId)
    }
  }
  if (state.pendingContinuations !== undefined) {
    requireValid(Array.isArray(state.pendingContinuations) && state.pendingContinuations.length <= RECORD_LIMIT)
    const sessions = new Set<string>()
    for (const value of state.pendingContinuations) {
      const pending = record(value, ['workspace', 'session', 'continuationId', 'registrationId', 'directory'])
      requireValid(authorityId(pending.workspace) && posix.isAbsolute(pending.workspace) && posix.resolve(pending.workspace) === pending.workspace
        && bindingId(pending.session) && authorityId(pending.registrationId)
        && authorityId(pending.continuationId) && !continuationIds.has(pending.continuationId))
      requireValid(directoryPath(pending.directory) === posix.join(pending.workspace, 'sessions', pending.session))
      const sessionKey = JSON.stringify([pending.workspace, pending.session])
      requireValid(!sessions.has(sessionKey))
      sessions.add(sessionKey)
      continuationIds.add(pending.continuationId)
    }
  }
  return structuredClone(value as CompositeRecoveryState)
}
