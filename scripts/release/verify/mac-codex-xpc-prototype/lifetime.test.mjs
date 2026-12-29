import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyFixtureLifetime } from './lifetime.mjs'

test('accepts split receipt and requires both processes to disappear', async () => {
  let running = true
  await verifyFixtureLifetime({
    start: async (command, observe) => {
      const tag = command.match(/MUSKEG_LIFETIME_[a-f0-9]+/)[0]
      for (const delta of [tag.slice(0, 8), tag.slice(8) + ' 101 102\n'])
        observe({ method: 'item/commandExecution/outputDelta', params: { threadId: 't', turnId: 'u', delta } })
      return { threadId: 't', turnId: 'u' }
    },
    interrupt: async (thread, turn) => { assert.deepEqual([thread, turn], ['t', 'u']); running = false },
    isAlive: () => running,
  })
})

test('rejects a missing positive control without interrupting', async () => {
  await assert.rejects(verifyFixtureLifetime({
    start: async (command, observe) => {
      const tag = command.match(/MUSKEG_LIFETIME_[a-f0-9]+/)[0]
      observe({ method: 'item/commandExecution/outputDelta', params: { threadId: 't', turnId: 'u', delta: tag + ' 101 102\n' } })
      return { threadId: 't', turnId: 'u' }
    },
    interrupt: async () => { throw Error('unexpected interrupt') },
    isAlive: pid => pid === 101,
  }), /positive control/)
})

test('requires a live turn even after the worker receipt was observed', async () => {
  await assert.rejects(verifyFixtureLifetime({
    start: async (command, observe) => {
      const tag = command.match(/MUSKEG_LIFETIME_[a-f0-9]+/)[0]
      observe({ method: 'item/commandExecution/outputDelta', params: { threadId: 't', turnId: 'u', delta: tag + ' 101 102\n' } })
      observe({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'u' } } })
      return { threadId: 't', turnId: 'u' }
    },
    interrupt: async () => { throw Error('unexpected interrupt') },
    isAlive: () => true,
  }), /turn ended before the live lifetime control/)
})
