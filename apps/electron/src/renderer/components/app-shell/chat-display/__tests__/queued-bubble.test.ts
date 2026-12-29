import { describe, expect, it } from 'bun:test'
import type { MessageBubbleProps } from '../MessageBubble'
import { messageBubblePropsEqual } from '../message-bubble-memo'

describe('queued message memoization', () => {
  it('rerenders the same message when it starts processing', () => {
    const props: MessageBubbleProps = { message: { id: 'one', role: 'user', content: 'prompt', timestamp: 1, isQueued: true }, onOpenFile: () => {}, onOpenUrl: () => {} }
    const next = { ...props, message: { ...props.message, isQueued: false } }
    expect(messageBubblePropsEqual(props, next)).toBe(false)
    expect(messageBubblePropsEqual(props, props)).toBe(true)
  })
})
