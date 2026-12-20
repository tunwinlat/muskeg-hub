import { describe, expect, test } from 'bun:test';
import { MAX_SDK_TRANSCRIPT_LINE_BYTES, parseSdkTranscript } from '../sdk-transcript-parser.ts';

const id = '12345678-1234-4123-8123-123456789abc';
const line = (type: string, sessionId = id) => JSON.stringify({ type, sessionId, message: { role: type, content: 'synthetic' } });
const bytes = (value: string) => new TextEncoder().encode(value);

describe('SDK transcript parser', () => {
  test('keeps conversation records in order and reports a damaged tail', () => {
    const parsed = parseSdkTranscript(bytes(`${line('user')}\n${line('assistant')}\n{"type":`), id);
    expect(parsed.records.map(record => record.type)).toEqual(['user', 'assistant']);
    expect(parsed.incompleteTail).toBe(true);
  });
  test('rejects empty, corrupt middle, oversized and foreign records', () => {
    for (const input of ['', '{', `${line('user')}\n{\n${line('assistant')}`, 'x'.repeat(MAX_SDK_TRANSCRIPT_LINE_BYTES + 1), line('user', 'other')]) {
      expect(() => parseSdkTranscript(bytes(input), id)).toThrow();
    }
  });
  test('ignores metadata and accepts a complete final line', () => {
    const parsed = parseSdkTranscript(bytes(`{"type":"summary"}\n${line('user')}`), id);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.incompleteTail).toBe(false);
  });
});
