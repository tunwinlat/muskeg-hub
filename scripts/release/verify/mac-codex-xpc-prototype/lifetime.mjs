// Test-only: observes one finite shell and its direct sleep child. Never signals PIDs.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
const bounded = async (promise, ms, message) => {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })])
  } finally { clearTimeout(timer) }
}
const alive = pid => {
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

// start(command, observe) must register observe before turn/start and resolve to
// {threadId, turnId}; interrupt(threadId, turnId) must await turn/interrupt.
// The caller must unregister the observer and close the fixture on all outcomes.
export async function verifyFixtureLifetime({ start, interrupt, isAlive = alive, now = Date.now, sleep = pause }) {
  const tag = 'MUSKEG_LIFETIME_' + randomBytes(16).toString('hex')
  // 60 seconds is longer than both bounded observation windows combined.
  const command = `/bin/sh -c 'sleep 60 & child=$!; printf "${tag} %s %s\\n" "$$" "$child"; wait "$child"'`
  let output = ''
  let overflow = false
  let completed = false
  let identity
  const queued = []
  const consume = ({ method, params }) => {
    if (!identity) { if (queued.length < 256) queued.push({ method, params }); else overflow = true; return }
    if (params?.threadId !== identity.threadId || (params?.turnId ?? params?.turn?.id) !== identity.turnId) return
    if (method === 'item/commandExecution/outputDelta' && typeof params.delta === 'string') {
      output += params.delta
      if (output.length > 8192) overflow = true
    }
    if (method === 'turn/completed') completed = true
  }
  const startedAt = now()
  identity = await bounded(start(command, consume), 10_000, 'fixture start timed out')
  assert(identity?.threadId && identity?.turnId, 'missing turn identity')
  for (const event of queued) consume(event)
  const deadline = startedAt + 12_000
  let pids
  while (now() < deadline) {
    assert(!overflow, 'lifetime stream exceeded limit')
    assert(!completed, 'turn ended before the live lifetime control')
    const match = output.match(new RegExp(tag + ' ([1-9][0-9]{0,9}) ([1-9][0-9]{0,9})\\n'))
    if (match) {
      pids = match.slice(1).map(Number)
      assert(pids.every(Number.isSafeInteger) && pids[0] !== pids[1], 'invalid fixture identifiers')
      break
    }
    await sleep(50)
  }
  assert(pids, 'fixture receipt timed out')
  assert(pids.every(isAlive), 'fixture positive control failed')
  await bounded(interrupt(identity.threadId, identity.turnId), 10_000, 'fixture interrupt timed out')
  const stopDeadline = Math.min(startedAt + 25_000, now() + 10_000)
  while (now() < stopDeadline) {
    if (pids.every(pid => !isAlive(pid))) return
    await sleep(50)
  }
  throw new Error('fixture descendants remained alive after interrupt')
}
