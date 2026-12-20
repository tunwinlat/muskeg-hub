import { randomUUID } from 'node:crypto';
import type { StoredMessage } from '@craft-agent/core/types';
import type { ParsedSdkTranscript } from './sdk-transcript-parser.ts';

function resultText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.flatMap(block => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n');
}

/** Convert validated Claude conversation records without importing SDK display metadata. */
export function convertClaudeSdkTranscript(transcript: ParsedSdkTranscript): StoredMessage[] {
  const messages: StoredMessage[] = [];
  const tools = new Map<string, StoredMessage>();
  for (const record of transcript.records) {
    if ((record as unknown as Record<string, unknown>).isMeta === true) continue;
    const time = record.timestamp ? Date.parse(record.timestamp) : NaN;
    const timestamp = Number.isFinite(time) ? time : undefined;
    const content = record.message.content;
    const blocks: unknown[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content as unknown[];
    for (const item of blocks) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const block = item as Record<string, unknown>;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        messages.push({ id: randomUUID(), type: record.type, content: block.text, timestamp });
      } else if (record.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        const message: StoredMessage = { id: randomUUID(), type: 'tool', content: '', timestamp, toolName: block.name, toolUseId: block.id, toolStatus: 'pending',
          ...(block.input && typeof block.input === 'object' && !Array.isArray(block.input) ? { toolInput: block.input as Record<string, unknown> } : {}) };
        messages.push(message);
        tools.set(block.id, message);
      } else if (record.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const tool = tools.get(block.tool_use_id);
        if (tool) {
          tool.toolResult = resultText(block.content);
          tool.isError = block.is_error === true;
          tool.toolStatus = tool.isError ? 'error' : 'completed';
        }
      }
    }
  }
  if (!messages.length) throw new Error('Transcript contains no recoverable messages');
  return messages;
}
