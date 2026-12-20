/** Bounded decoding of a Claude transcript. This module does not locate or write files. */
export const MAX_SDK_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
export const MAX_SDK_TRANSCRIPT_LINE_BYTES = 1024 * 1024;

export class UnsupportedSdkLineageError extends Error {
  constructor() { super('Unsupported transcript lineage'); }
}

export interface SdkTranscriptRecord {
  type: 'user' | 'assistant';
  sessionId: string;
  timestamp?: string;
  message: Record<string, unknown>;
}

export interface ParsedSdkTranscript {
  records: SdkTranscriptRecord[];
  incompleteTail: boolean;
}

// Claude also writes bookkeeping entries alongside conversation entries. Unknown entries are
// rejected rather than silently discarded: they may represent a new conversation format.
const METADATA_TYPES = new Set(['summary', 'file-history-snapshot', 'queue-operation', 'progress', 'system', 'custom-title', 'agent-name', 'pr-link', 'attachment', 'attribution-snapshot', 'tag']);

/**
 * Decode only conversation records belonging to the requested session. Metadata records are
 * ignored. Reject corruption before the final line: silently skipping it could misrepresent the
 * conversation. A malformed final line is the one crash-recovery exception.
 */
export function parseSdkTranscript(bytes: Uint8Array, sessionId: string): ParsedSdkTranscript {
  if (bytes.byteLength > MAX_SDK_TRANSCRIPT_BYTES) throw new Error('Transcript too large');
  const records: SdkTranscriptRecord[] = [];
  let incompleteTail = false;
  let previousUuid: string | null | undefined;
  let lineageMode: boolean | undefined;
  const seenUuids = new Set<string>();
  let start = 0;
  while (start < bytes.length) {
    let end = bytes.indexOf(10, start);
    const terminated = end !== -1;
    if (!terminated) end = bytes.length;
    if (end - start > MAX_SDK_TRANSCRIPT_LINE_BYTES) throw new Error('Transcript line too large');
    const line = bytes.subarray(start, end);
    start = end + 1;
    if (line.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
    } catch {
      // A final newline does not rule out a truncated or damaged last record.
      if (start >= bytes.length) { incompleteTail = true; break; }
      throw new Error('Invalid transcript record');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid transcript record');
    const record = value as Record<string, unknown>;
    // Compaction can sever the parent chain; choosing a branch by file order can
    // silently mix abandoned history into the recovered chat. Refuse it until
    // we can establish the active lineage from a supported SDK contract.
    if (record.isSidechain === true || record.subtype === 'compact_boundary' || record.isCompactSummary === true || record.logicalParentUuid != null) {
      throw new UnsupportedSdkLineageError();
    }
    if (record.type !== 'user' && record.type !== 'assistant') {
      if (typeof record.type !== 'string' || !METADATA_TYPES.has(record.type)) throw new Error('Unsupported transcript record');
      continue;
    }
    const hasLineage = 'uuid' in record || 'parentUuid' in record;
    if (lineageMode !== undefined && lineageMode !== hasLineage) throw new UnsupportedSdkLineageError();
    lineageMode = hasLineage;
    if (hasLineage) {
      if (typeof record.uuid !== 'string' || !record.uuid || seenUuids.has(record.uuid) || (record.parentUuid !== null && typeof record.parentUuid !== 'string') ||
          (previousUuid === undefined ? record.parentUuid !== null : record.parentUuid !== previousUuid)) {
        throw new UnsupportedSdkLineageError();
      }
      previousUuid = record.uuid;
      seenUuids.add(record.uuid);
    }
    if (record.sessionId !== sessionId || !record.message || typeof record.message !== 'object' || Array.isArray(record.message)) {
      throw new Error('Invalid conversation record');
    }
    const message = record.message as Record<string, unknown>;
    if (message.role !== record.type || (typeof message.content !== 'string' && !Array.isArray(message.content))) {
      throw new Error('Unsupported conversation schema');
    }
    if (Array.isArray(message.content) && !message.content.every(block =>
      block !== null && typeof block === 'object' && !Array.isArray(block) && typeof block.type === 'string')) {
      throw new Error('Unsupported conversation content');
    }
    records.push(record as unknown as SdkTranscriptRecord);
  }
  if (records.length === 0) throw new Error('Transcript contains no conversation records');
  return { records, incompleteTail };
}
