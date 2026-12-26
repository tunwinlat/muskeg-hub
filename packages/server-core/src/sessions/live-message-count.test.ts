import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { SessionManager, createManagedSession } from './SessionManager'

test('a metadata probe counts live messages without loading or transmitting history', () => {
  const manager = new SessionManager()
  const workspace = { id: 'w', name: 'example', rootPath: tmpdir(), createdAt: 1 }
  const chat = createManagedSession({ id: 's' }, workspace as never, { messagesLoaded: false })
  chat.messageCount = 10
  ;(manager as any).sessions.set(chat.id, chat)
  expect(manager.getSessionSnapshot(chat.id)?.messageCount).toBe(10)
  chat.messagesLoaded = true
  chat.messages.push({ id: 'm', role: 'user', content: 'example', timestamp: 1 })
  expect(manager.getSessionSnapshot(chat.id)).toMatchObject({ messageCount: 1, messages: [] })
})
