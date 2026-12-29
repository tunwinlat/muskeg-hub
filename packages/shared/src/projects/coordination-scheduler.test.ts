import { expect, test } from 'bun:test'
import { isolatedAttempt, recoverCoordinationRun, validateCoordinationInput } from './coordination-scheduler'
import type { CoordinationRun } from './coordination-contract'

test('budgets and explicit peer briefs are bounded', () => {
  const briefs = [{ projectId: 'peer', text: 'review this' }]
  expect(validateCoordinationInput(briefs)).toEqual({ durationMinutes: 10, maxAttempts: 12 })
  expect(() => validateCoordinationInput(briefs, { maxAttempts: 33 })).toThrow()
  expect(() => validateCoordinationInput(briefs, { durationMinutes: 61 })).toThrow()
  expect(() => validateCoordinationInput([...briefs, ...briefs])).toThrow()
  expect(() => validateCoordinationInput(Array.from({ length: 9 }, (_, i) => ({ projectId: String(i), text: 'x' })))).toThrow()
})

test('adapter receives only the selected brief and respects cancellation', async () => {
  const controller = new AbortController()
  let received: unknown
  const adapter = { reply: async (input: unknown) => { received = input; return 'ok' } }
  expect(await isolatedAttempt(adapter, { projectId: 'b', text: 'brief' }, controller.signal)).toBe('ok')
  expect(received).toEqual({ projectId: 'b', brief: 'brief', signal: controller.signal })
  controller.abort()
  await expect(isolatedAttempt(adapter, { projectId: 'b', text: 'brief' }, controller.signal)).rejects.toThrow('COORDINATION_STOPPED')
})

test('restart fails closed rather than replaying', () => {
  const run = { status: 'running', deadline: 100 } as CoordinationRun
  expect(recoverCoordinationRun(run, 99).status).toBe('needs_review')
  expect(recoverCoordinationRun(run, 100).status).toBe('expired')
})
