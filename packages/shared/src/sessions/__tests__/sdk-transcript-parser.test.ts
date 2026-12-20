import { describe, expect, test } from 'bun:test';
import { MAX_SDK_TRANSCRIPT_LINE_BYTES, parseSdkTranscript } from '../sdk-transcript-parser.ts';

const id = '12345678-1234-4123-8123-123456789abc';
const line = (type: string, sessionId = id) => JSON.stringify({ type, sessionId, uuid: type, parentUuid: type === 'assistant' ? 'user' : null, message: { role: type, content: 'synthetic' } });
const bytes = (value: string) => new TextEncoder().encode(value);

describe('SDK transcript parser', () => {
  test('accepts a linear lineage but refuses branches, sidechains and compaction', () => {
    const node = (uuid: string, parentUuid: string | null, extra = {}) => JSON.stringify({ type: 'user', sessionId: id, uuid, parentUuid, message: { role: 'user', content: uuid }, ...extra });
    expect(parseSdkTranscript(bytes([node('a', null), node('b', 'a')].join('\n')), id).records).toHaveLength(2);
    for (const lines of [
      [node('a', null), node('b', 'a'), node('c', 'a')],
      [node('a', null), node('b', 'a', { isSidechain: true })],
      [node('a', null), JSON.stringify({ type: 'system', subtype: 'compact_boundary' }), node('b', null)],
      [node('a', null), JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'x' } })],
      [JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: 'x' } })],
      [node('a', null), node('a', 'a')],
      [node('a', 'missing')],
    ]) expect(() => parseSdkTranscript(bytes(lines.join('\n')), id)).toThrow('lineage');
  });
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
  test('accepts known SDK bookkeeping records', () => {
    const entries = ['attachment', 'attribution-snapshot', 'tag'].map(type => JSON.stringify({ type }));
    expect(parseSdkTranscript(bytes([line('user'), ...entries].join('\n')), id).records).toHaveLength(1);
  });
  test('rejects arbitrary JSON and unsupported conversation shapes even at the tail', () => {
    const bad = [
      '{}',
      JSON.stringify({ type: 'future-conversation', sessionId: id }),
      JSON.stringify({ type: 'user', sessionId: id, message: {} }),
      JSON.stringify({ type: 'user', sessionId: id, message: { role: 'assistant', content: 'x' } }),
      JSON.stringify({ type: 'user', sessionId: id, message: { role: 'user', content: [null] } }),
    ];
    for (const value of bad) {
      expect(() => parseSdkTranscript(bytes(`${line('user')}\n${value}`), id)).toThrow();
    }
  });
  test('recovers a malformed newline-terminated tail but rejects a malformed middle line', () => {
    expect(parseSdkTranscript(bytes(`${line('user')}\n{\n`), id).incompleteTail).toBe(true);
    expect(() => parseSdkTranscript(bytes(`${line('user')}\n{\n${line('assistant')}\n`), id)).toThrow();
  });
});
