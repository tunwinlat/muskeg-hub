import { expect, it } from 'bun:test'
import { raceHandoffDeadline } from './handoff-deadline'
import { isErrorCode } from '@craft-agent/shared/protocol'

it('preserves the handoff drain refusal as a recognized transport error', () => {
  expect(isErrorCode('HANDOFF_DRAIN_PENDING')).toBe(true)
})

it('bounds the caller and aborts while underlying ownership remains pending', async () => {
  const controller = new AbortController()
  let complete!: (value: string) => void
  let settled = false
  const held = new Promise<string>(resolve => { complete = resolve }).finally(() => { settled = true })
  await expect(raceHandoffDeadline(held, controller, 10)).rejects.toThrow('Handoff summary timed out')
  expect(controller.signal.aborted).toBe(true)
  expect(settled).toBe(false)
  complete('late')
  expect(await held).toBe('late')
})

it('returns a completed result without a late cancellation', async () => {
  const controller = new AbortController()
  expect(await raceHandoffDeadline(Promise.resolve('ready'), controller, 10)).toBe('ready')
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(controller.signal.aborted).toBe(false)
})

it('bounds the caller when an attachment cancels before the deadline', async () => {
  const controller = new AbortController()
  const waiting = raceHandoffDeadline(new Promise<void>(() => {}), controller, 10_000)
  controller.abort()
  await expect(waiting).rejects.toThrow('Handoff summary cancelled')
})
