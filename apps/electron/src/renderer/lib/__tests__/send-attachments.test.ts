import { describe, expect, it } from 'bun:test'
import type { FileAttachment, StoredAttachment } from '../../../shared/types'
import { buildSendAttachments } from '../send-attachments'

const original = (name: string): FileAttachment => ({
  type: 'image', path: `/in/${name}`, name, mimeType: 'image/heic', base64: 'ORIGINAL-BIG', size: 1,
})
const stored = (name: string, resized?: string): StoredAttachment => ({
  id: name, type: 'image', name, mimeType: 'image/jpeg', size: 1, storedPath: `/s/${name}`,
  thumbnailBase64: 'THUMB', ...(resized ? { resizedBase64: resized } : {}),
} as StoredAttachment)

describe('buildSendAttachments', () => {
  it('folds the resized copy into model input and strips it from the stored attachments', () => {
    const inputStored = [stored('a.jpg', 'RESIZED-A'), stored('b.jpg')]
    const { modelInput, stored: out } = buildSendAttachments([original('a.heic'), original('b.heic')], inputStored)

    expect(modelInput[0].base64).toBe('RESIZED-A')
    expect(modelInput[0].mimeType).toBe('image/jpeg')
    expect(modelInput[0].storedPath).toBe('/s/a.jpg')
    expect(modelInput[1].base64).toBe('ORIGINAL-BIG') // no resized copy: keep the original

    for (const att of out) expect('resizedBase64' in att).toBe(false)
    expect(out[0].thumbnailBase64).toBe('THUMB') // the bubble's thumbnail stays
    expect(out[0].storedPath).toBe('/s/a.jpg')
  })

  it('does not mutate the records it was given', () => {
    const inputStored = [stored('a.jpg', 'RESIZED-A')]
    buildSendAttachments([original('a.heic')], inputStored)
    expect(inputStored[0].resizedBase64).toBe('RESIZED-A')
  })

  it('sends the original when a stored record is missing', () => {
    const o = original('a.heic')
    const { modelInput } = buildSendAttachments([o], [])
    expect(modelInput[0]).toBe(o)
  })
})
