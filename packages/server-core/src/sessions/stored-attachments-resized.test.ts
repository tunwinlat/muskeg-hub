import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as backendFactory from '../../../shared/src/agent/backend/factory.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'

/**
 * `file:storeAttachment` still returns `resizedBase64` and the renderer still folds it into the
 * FileAttachment it sends as model input. The recorded message, the queue entry and the retry copy
 * must not keep it.
 */
describe('sendMessage and resizedBase64', () => {
  let tmpRoot: string
  let sm: SessionManager

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-resized-'))
    sm = new SessionManager()
  })
  afterEach(() => {
    mock.restore()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('records the user message without resizedBase64 and queues the model input untouched', async () => {
    spyOn(backendFactory, 'resolveSessionConnection').mockReturnValue({ providerType: 'pi', midStreamBehavior: 'queue' } as any)
    const workspace = { id: 'ws-test', name: 'Test', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession({ id: 'resized', name: 'resized' }, workspace as never, { messagesLoaded: true })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(managed.id, managed)
    managed.isProcessing = true // queue path: the message is recorded and held without starting a turn
    ;(sm as any).persistSession = () => {}
    ;(sm as any).flushSession = async () => {}
    const events: any[] = []
    sm.setEventSink((_channel, _target, event) => events.push(event))

    const attachments = [{ name: 'shot.png', type: 'image', mimeType: 'image/png', base64: 'RESIZED-IMAGE-BYTES' }] as any
    const storedAttachments = [{
      id: 'a1', type: 'image', name: 'shot.png', mimeType: 'image/png', size: 5,
      storedPath: join(tmpRoot, 'attachments', 'a1_shot.png'),
      thumbnailBase64: 'THUMB', wasResized: true, resizedBase64: 'RESIZED-IMAGE-BYTES',
    }] as any

    await sm.sendMessage(managed.id, 'look', attachments, storedAttachments)

    const recorded = managed.messages[0]!.attachments![0]!
    expect(recorded).not.toHaveProperty('resizedBase64')
    expect(recorded).toMatchObject({ thumbnailBase64: 'THUMB', storedPath: storedAttachments[0].storedPath, wasResized: true })
    expect(JSON.stringify(managed.messages)).not.toContain('RESIZED-IMAGE-BYTES')
    expect(JSON.stringify(events)).not.toContain('RESIZED-IMAGE-BYTES')
    expect(managed.messageQueue[0]!.storedAttachments![0]).not.toHaveProperty('resizedBase64')
    // The model input keeps the image bytes
    expect(managed.messageQueue[0]!.attachments).toBe(attachments)
    expect(attachments[0].base64).toBe('RESIZED-IMAGE-BYTES')
    // The caller's own object is not modified
    expect(storedAttachments[0].resizedBase64).toBe('RESIZED-IMAGE-BYTES')
  })
})
