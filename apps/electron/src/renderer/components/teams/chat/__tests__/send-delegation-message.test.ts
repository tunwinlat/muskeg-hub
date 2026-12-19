import { describe, expect, it } from 'bun:test'
import { sendDelegationMessage } from '../send-delegation-message'

const GENERIC = 'Something went wrong. Try again.'

describe('sendDelegationMessage (activity strip)', () => {
  it('reports sent only after the RPC resolved, with the trimmed text', async () => {
    const calls: Array<[string, string]> = []
    let resolve!: () => void
    const pending = new Promise<void>(r => { resolve = r })
    const promise = sendDelegationMessage(async (id, text) => { calls.push([id, text]); await pending }, 's1', '  hello  ', GENERIC)
    let settled = false
    void promise.then(() => { settled = true })
    await Promise.resolve()
    // Not "sent" while the RPC is still in flight
    expect(settled).toBe(false)
    expect(calls).toEqual([['s1', 'hello']])
    resolve()
    expect(await promise).toEqual({ ok: true })
  })

  it('a rejected RPC is a failure with its message, never a success', async () => {
    const result = await sendDelegationMessage(async () => { throw new Error('Session not found') }, 's1', 'hi', GENERIC)
    expect(result).toEqual({ ok: false, message: 'Session not found', privateLocked: false })
  })

  it('an error without text falls back to the generic message', async () => {
    expect(await sendDelegationMessage(async () => { throw new Error('  ') }, 's1', 'hi', GENERIC))
      .toEqual({ ok: false, message: GENERIC, privateLocked: false })
    expect(await sendDelegationMessage(async () => { throw '' }, 's1', 'hi', GENERIC))
      .toEqual({ ok: false, message: GENERIC, privateLocked: false })
  })

  it('flags a private-locked refusal (by code, and by the token in the message)', async () => {
    const byCode = Object.assign(new Error('refused'), { code: 'PRIVATE_LOCKED' })
    expect(await sendDelegationMessage(async () => { throw byCode }, 's1', 'hi', GENERIC))
      .toMatchObject({ ok: false, privateLocked: true })
    expect(await sendDelegationMessage(async () => { throw new Error('PRIVATE_LOCKED: unlock first') }, 's1', 'hi', GENERIC))
      .toMatchObject({ ok: false, privateLocked: true })
  })

  it('sends nothing for blank text', async () => {
    let called = false
    expect(await sendDelegationMessage(async () => { called = true }, 's1', '   ', GENERIC)).toBeNull()
    expect(called).toBe(false)
  })
})
