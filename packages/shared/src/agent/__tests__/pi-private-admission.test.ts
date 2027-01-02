import { afterEach, expect, test } from 'bun:test'
import { PiAgent } from '../pi-agent.ts'

const agents: PiAgent[] = []
afterEach(() => { for (const agent of agents.splice(0)) agent.destroy() })
function fixture(): any {
  const agent = new PiAgent({ provider: 'pi', isHeadless: true, privatePiModelPin: 'gpt-4.1',
    workspace: { id: 'fixture', name: 'Fixture', rootPath: '/tmp/fixture' } as any })
  agents.push(agent)
  return agent
}
async function drain(stream: AsyncIterable<any>) { const events = []; for await (const event of stream) events.push(event); return events }

test('rechecks the live authority after startup and before sending a Pi prompt', async () => {
  const agent = fixture()
  let started!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  agent.ensureSubprocess = async () => { started(); await blocked }
  const sent: any[] = []
  agent.send = (message: unknown) => sent.push(message)
  let allowed = true
  const done = drain(agent.chatImpl('fixture', undefined, { privatePiAuthorize: () => { if (!allowed) throw new Error('revoked') } }))
  await entered
  allowed = false
  release()
  const events = await done
  expect(sent.some(message => message.type === 'prompt')).toBe(false)
  expect(events.some(event => event.type === 'error' || event.type === 'typed_error')).toBe(true)
})

test('a failed Private resume never starts a fresh child with reconstructed history', async () => {
  const agent = fixture()
  let starts = 0
  agent.piSessionId = 'old-session'
  agent.ensureSubprocess = async () => { starts++; throw new Error('synthetic failure') }
  const sent: any[] = []
  agent.send = (message: unknown) => sent.push(message)
  await drain(agent.chatImpl('fixture', undefined, { privatePiAuthorize: () => {} }))
  expect(starts).toBe(1)
  expect(agent.piSessionId).toBe('old-session')
  expect(sent.some(message => message.type === 'prompt')).toBe(false)
})
