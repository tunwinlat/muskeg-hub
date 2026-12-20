import { describe, expect, it } from 'bun:test'
import { extractSessionMeta, sessionMetaEqual } from '../sessions'
import type { Session } from '../../../shared/types'

describe('recovered session metadata', () => {
  it('preserves the marker and detects a change to it', () => {
    const session: Session = { id: 'recovered', workspaceId: 'ws', workspaceName: 'Workspace', lastMessageAt: 0, messages: [], isProcessing: false, isRecovered: true }
    const recovered = extractSessionMeta(session)
    expect(recovered.isRecovered).toBe(true)
    expect(sessionMetaEqual(recovered, extractSessionMeta({ ...session, isRecovered: false }))).toBe(false)
  })
})
