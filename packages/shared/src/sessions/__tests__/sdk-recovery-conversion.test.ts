import { describe, expect, test } from 'bun:test';
import { parseSdkTranscript } from '../sdk-transcript-parser.ts';
import { convertClaudeSdkTranscript } from '../sdk-recovery-conversion.ts';

const id = '12345678-1234-4123-8123-123456789abc';
function transcript(records: object[]) {
  return parseSdkTranscript(new TextEncoder().encode(records.map((record, index) => JSON.stringify({ ...record, uuid: String(index), parentUuid: index ? String(index - 1) : null })).join('\n')), id);
}
const record = (type: string, content: unknown, extra = {}) => ({ type, sessionId: id, timestamp: '2026-01-01T00:00:00Z', message: { role: type, content }, ...extra });

describe('Claude recovery conversion', () => {
  test('keeps text and tool call order and folds results into the matching call', () => {
    const messages = convertClaudeSdkTranscript(transcript([
      record('user', 'hello'),
      record('assistant', [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'call', name: 'Read', input: { path: 'example' }, displayMeta: { secret: true } }]),
      record('user', [{ type: 'tool_result', tool_use_id: 'call', content: [{ type: 'text', text: 'failure' }, { type: 'image', source: {} }], is_error: true }]),
      record('assistant', 'done'),
    ]));
    expect(messages.map(m => m.type)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(messages[2]).toMatchObject({ toolName: 'Read', toolUseId: 'call', toolResult: 'failure', toolStatus: 'error', isError: true });
    expect(messages[2]?.toolDisplayMeta).toBeUndefined();
    expect(messages[0]?.timestamp).toBe(Date.parse('2026-01-01T00:00:00Z'));
  });
  test('ignores bookkeeping and attachment-only messages and refuses an empty conversion', () => {
    expect(() => convertClaudeSdkTranscript(transcript([
      record('user', 'internal', { isMeta: true }),
      record('user', [{ type: 'image', source: {} }]),
    ]))).toThrow();
  });
});
