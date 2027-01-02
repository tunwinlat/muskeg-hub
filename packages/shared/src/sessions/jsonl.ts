/**
 * JSONL Session Storage
 *
 * Helpers for reading/writing sessions in JSONL format.
 * Format: Line 1 = SessionHeader, Lines 2+ = StoredMessage (one per line)
 */

import { constants, openSync, readSync, closeSync, statSync, readFileSync, existsSync } from 'fs';
import type { BigIntStats, Stats } from 'fs';
import { lstat, open, stat, unlink } from 'fs/promises';
import type { FileHandle } from 'fs/promises';
import { dirname } from 'path';
import type { SessionHeader, StoredSession, StoredMessage, SessionTokenUsage } from './types.ts';
import type { PermissionMode } from '../agent/mode-types.ts';
import { parsePermissionMode } from '../agent/mode-types.ts';
import { toPortablePath, expandPath, normalizePath } from '../utils/paths.ts';
import { debug } from '../utils/debug.ts';
import { safeJsonParse } from '../utils/files.ts';
import { withTimeout } from '../utils/async.ts';
import { atomicWriteFileSyncDurable, beginAtomicWrite, createAtomicTempFile, replaceFile } from '../utils/atomic-replace.ts';
import { pickSessionFields } from './utils.ts';
import { stripResizedBase64InPlace } from './strip-resized-base64.ts';
import { publishSessionFile, publishSessionFileSync, SessionPublicationBusy } from './session-publication.ts';

/**
 * Per-file backstop timeout for an async session-header read. Resident 8 KiB
 * reads are sub-millisecond; this only fires for a pathologically slow read we
 * couldn't rule out from metadata (e.g. a non-macOS cloud file). Generous so a
 * healthy-but-slow disk is never dropped.
 */
export const SESSION_HEADER_READ_TIMEOUT_MS = 2000;

/** Bytes read per step while looking for the end of the header line */
const SESSION_HEADER_CHUNK_BYTES = 8192;

/**
 * Upper bound for a header line. Headers carry session metadata, and a team delegation
 * stores its full task brief there, so they can be well over 8 KiB. A file whose first
 * line is longer than this is treated as unreadable.
 */
export const SESSION_HEADER_MAX_BYTES = 1024 * 1024;

/**
 * The first line of the bytes read so far. The readers below read in chunks until a
 * newline, EOF, or the size cap.
 */
function firstLineFromChunks(chunks: Buffer[], total: number): string {
  const content = Buffer.concat(chunks, total);
  const newline = content.indexOf(0x0a);
  return content.toString('utf-8', 0, newline >= 0 ? newline : content.length);
}

function readFirstLineSync(fd: number, requireComplete = false): string {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < SESSION_HEADER_MAX_BYTES) {
    const chunk = Buffer.alloc(SESSION_HEADER_CHUNK_BYTES);
    const bytesRead = readSync(fd, chunk, 0, chunk.length, total);
    if (bytesRead <= 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (chunk.subarray(0, bytesRead).includes(0x0a)) break;
  }
  if (requireComplete && total >= SESSION_HEADER_MAX_BYTES && !chunks[chunks.length - 1]?.includes(0x0a)) {
    const next = Buffer.alloc(1);
    if (readSync(fd, next, 0, 1, total) > 0) throw new Error('Session header exceeds read limit');
  }
  return firstLineFromChunks(chunks, total);
}

async function readFirstLineAsync(handle: FileHandle): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < SESSION_HEADER_MAX_BYTES) {
    const chunk = Buffer.alloc(SESSION_HEADER_CHUNK_BYTES);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, total);
    if (bytesRead <= 0) break;
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (chunk.subarray(0, bytesRead).includes(0x0a)) break;
  }
  return firstLineFromChunks(chunks, total);
}

/**
 * Heuristic for a cloud-evicted (dataless / File-Provider-offloaded) file on
 * macOS: it reports a logical size but zero allocated blocks, so its content is
 * not resident. Opening/reading it would block on hydration (iCloud / File
 * Provider) — potentially the Electron main thread — so callers skip these
 * instead of reading them. `stat` itself is metadata-only and does NOT trigger
 * materialization, which is what makes this check safe.
 *
 * Guarded to darwin: `blocks` isn't a reliable residency signal for Windows
 * cloud reparse points, and session.jsonl is never sparse, so on macOS
 * `size > 0 && blocks === 0` reliably means "not resident".
 *
 * Exported for unit testing the heuristic; not re-exported from the package barrel.
 */
export function isLikelyEvicted(stats: Pick<Stats, 'size' | 'blocks'>): boolean {
  return process.platform === 'darwin' && stats.size > 0 && stats.blocks === 0;
}

// ============================================================
// Session Path Portability
// ============================================================

const SESSION_PATH_TOKEN = '{{SESSION_PATH}}';

/**
 * Replace absolute session directory paths with a portable token.
 * Applied after JSON.stringify so paths embedded anywhere in message content
 * (datatable src, planPath, attachment storedPath, etc.) are made portable.
 */
export function makeSessionPathPortable(jsonLine: string, sessionDir: string): string {
  if (!sessionDir) return jsonLine;
  const normalized = normalizePath(sessionDir);
  let result = jsonLine.replaceAll(normalized, SESSION_PATH_TOKEN);
  // On Windows, also replace JSON-escaped backslash paths
  // (JSON.stringify escapes \ to \\, so C:\foo becomes C:\\foo in JSON strings)
  if (sessionDir !== normalized) {
    const jsonEscaped = sessionDir.replaceAll('\\', '\\\\');
    result = result.replaceAll(jsonEscaped, SESSION_PATH_TOKEN);
  }
  return result;
}

/**
 * Expand the portable session path token back to an absolute path.
 * Applied before JSON.parse so all path references resolve correctly at runtime.
 */
export function expandSessionPath(jsonLine: string, sessionDir: string): string {
  if (!jsonLine.includes(SESSION_PATH_TOKEN)) return jsonLine;
  return jsonLine.replaceAll(SESSION_PATH_TOKEN, normalizePath(sessionDir));
}

function normalizePermissionMode(value: unknown): PermissionMode | undefined {
  if (typeof value !== 'string') return undefined;
  return parsePermissionMode(value) ?? undefined;
}

function normalizeHeaderPermissionModes<T extends SessionHeader>(header: T): T {
  const permissionMode = normalizePermissionMode(header.permissionMode);
  const previousPermissionMode = normalizePermissionMode(header.previousPermissionMode);

  if (permissionMode) {
    header.permissionMode = permissionMode;
  } else {
    delete (header as Partial<SessionHeader>).permissionMode;
  }

  if (previousPermissionMode) {
    header.previousPermissionMode = previousPermissionMode;
  } else {
    delete (header as Partial<SessionHeader>).previousPermissionMode;
  }

  return header;
}

/** A stored header line as the header readers return it: session paths expanded, permission modes normalized. */
function parseHeaderLine(line: string, sessionFile: string): SessionHeader {
  return normalizeHeaderPermissionModes(safeJsonParse(expandSessionPath(line, dirname(sessionFile))) as SessionHeader);
}

/**
 * Read only the header (first line) from a session.jsonl file.
 * Uses low-level fs to read minimal bytes for fast list loading.
 * requireComplete rejects a capped line with more bytes, allowing callers that
 * need full-loader compatibility to fall back instead of accepting a prefix.
 */
export function readSessionHeader(sessionFile: string, options?: { requireComplete?: boolean }): SessionHeader | null {
  let fd: number | undefined;
  try {
    // Skip cloud-evicted files: reading one would block this (often the Electron
    // main) thread on hydration. statSync is metadata-only and never materializes.
    if (isLikelyEvicted(statSync(sessionFile))) {
      debug('[jsonl] Skipping cloud-evicted session header (sync):', sessionFile);
      return null;
    }

    fd = openSync(sessionFile, 'r');
    return parseHeaderLine(readFirstLineSync(fd, options?.requireComplete), sessionFile);
  } catch (error) {
    debug('[jsonl] Failed to read session header:', sessionFile, error);
    return null;
  } finally {
    // Always release the descriptor — a throw between openSync and the old
    // closeSync (e.g. readSync EINTR on a dataless file) used to leak it.
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed / gone */ }
    }
  }
}

/**
 * Read full session from JSONL file.
 * Parses header and all message lines.
 */
export function readSessionJsonl(sessionFile: string): StoredSession | null {
  try {
    const content = readFileSync(sessionFile, 'utf-8');
    const lines = content.split('\n').filter(Boolean);

    const firstLine = lines[0];
    if (!firstLine) return null;

    const sessionDir = dirname(sessionFile);
    const header = normalizeHeaderPermissionModes(
      safeJsonParse(expandSessionPath(firstLine, sessionDir)) as SessionHeader
    );
    // Parse messages resiliently: skip lines that fail to parse (e.g. truncated by crash)
    // rather than losing the entire session's messages.
    // Expand session path tokens before parsing so embedded paths resolve correctly.
    const expandedMessageLines = lines.slice(1).map(line => expandSessionPath(line, sessionDir));
    const messages = parseMessagesResilient(expandedMessageLines);

    // Migration: For sessions created before sdkCwd was added, use workingDirectory as fallback.
    // This is correct because the old code used workingDirectory for SDK's cwd parameter.
    const workingDir = header.workingDirectory ? expandPath(header.workingDirectory) : undefined;
    const sdkCwd = header.sdkCwd ? expandPath(header.sdkCwd) : workingDir;

    return {
      ...pickSessionFields(header),
      // Path expansion for portable paths
      workspaceRootPath: expandPath(header.workspaceRootPath),
      workingDirectory: workingDir,
      sdkCwd,
      // Runtime fields
      messages,
      tokenUsage: header.tokenUsage,
    } as StoredSession;
  } catch (error) {
    debug('[jsonl] Failed to read session:', sessionFile, error);
    return null;
  }
}

/**
 * Write session to JSONL format using atomic write (write-to-temp-then-rename).
 * Prevents file corruption if the process crashes mid-write: either the old
 * file remains intact or the new file is fully written. Never a partial file.
 *
 * Line 1: Header with pre-computed metadata
 * Lines 2+: Messages (one per line)
 */
export function writeSessionJsonl(sessionFile: string, session: StoredSession, beforeInitialReplace?: () => void): void {
  const header = createSessionHeader(session);
  const sessionDir = dirname(sessionFile);

  const lines = [
    makeSessionPathPortable(JSON.stringify(header), sessionDir),
    ...session.messages.map(m => makeSessionPathPortable(JSON.stringify(m), sessionDir)),
  ];

  // Never delete the old file first: rename() replaces it in one step (see utils/atomic-replace.ts)
  atomicWriteFileSyncDurable(sessionFile, lines.join('\n') + '\n', {
    mode: 0o600,
    modeMask: 0o600,
    ...(beforeInitialReplace && { uniqueTmp: true, tempLabel: 'unpublished' as const }),
    publish: replace => publishSessionFileSync(sessionFile, () => {
      if (privacyPublicationConflicts(header, readSessionHeader(sessionFile))) {
        throw new SessionPublicationBusy('Session became Private before publication');
      }
      if (beforeInitialReplace) {
        if (existsSync(sessionFile)) throw new SessionPublicationBusy('Initial session already exists');
        if ((beforeInitialReplace as () => unknown)() !== undefined) throw new Error('Initial publication guard must be synchronous');
      }
      replace();
    }),
  });
}

/** Full transcript writes may not change a policy-managed privacy pair; use an explicit patch. */
export function privacyPublicationConflicts(next: SessionHeader, previous: SessionHeader | null): boolean {
  if (next.privacyMode !== undefined && next.isPrivate !== true) return true;
  if (!previous) return false;
  if (!next.isPrivate && previous.isPrivate === true) return true;
  return (previous.privacyMode !== undefined || next.privacyMode !== undefined) &&
    (previous.isPrivate !== next.isPrivate || previous.privacyMode !== next.privacyMode);
}

/**
 * Change fields of a session.jsonl header (line 1) and copy the message lines over byte for byte,
 * streamed: a metadata change on a session whose messages aren't loaded then neither parses nor
 * holds its transcript. A key set to `undefined` is removed. The header is patched as stored
 * (portable paths stay as they are), so patch only fields that hold no paths. Atomic: the new file is
 * written to a temp file, which then replaces it in one step (`replaceFile`, which never deletes the
 * original first); `beforeReplace` gets the new header, as the header readers will return it, just
 * before that. Returns false when the file or its header
 * can't be read; throws when writing fails.
 *
 * Callers inside the app go through `sessionPersistenceQueue.patchHeader`, which orders this after
 * the session's queued writes.
 */
export async function rewriteSessionHeader(
  sessionFile: string,
  patch: Partial<Record<keyof SessionHeader, unknown>>,
  beforeReplace?: (header: SessionHeader) => void,
): Promise<boolean> {
  // Startup recovery leaves the temp of a write going on in this process alone
  const end = beginAtomicWrite(sessionFile);
  try {
    for (let attempt = 0; ; attempt++) {
      try { return await rewriteSessionHeaderUnguarded(sessionFile, patch, beforeReplace); }
      catch (error) {
        if (!(error instanceof SessionHeaderChanged) || attempt >= 2) throw error;
      }
    }
  } finally {
    end();
  }
}

class SessionHeaderChanged extends Error {}

async function rewriteSessionHeaderUnguarded(
  sessionFile: string,
  patch: Partial<Record<keyof SessionHeader, unknown>>,
  beforeReplace?: (header: SessionHeader) => void,
): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(sessionFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    debug('[jsonl] Failed to open session file for header rewrite:', sessionFile, error);
    return false;
  }

  let tmpFile: string;
  let headerLine: string;
  let source: BigIntStats;
  try {
    source = await handle.stat({ bigint: true });
    if (!source.isFile()) return false;
    const stored = await readStoredHeader(handle, sessionFile);
    if (!stored) return false;
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete stored.header[key];
      else stored.header[key] = value;
    }
    headerLine = JSON.stringify(stored.header);
    const temp = await createAtomicTempFile(sessionFile + '.header');
    tmpFile = temp.path;
    try {
      await temp.handle.writeFile(headerLine + '\n', 'utf-8');
      if (stored.messagesStart !== -1) {
        // Copy from the same open file that supplied the header, even if the path was replaced.
        for await (const chunk of handle.createReadStream({ start: stored.messagesStart, autoClose: false })) {
          await temp.handle.writeFile(chunk);
        }
      }
      await temp.handle.sync();
    } finally {
      await temp.handle.close();
    }
  } finally {
    await handle.close().catch(() => { /* already closed */ });
  }

  await publishSessionFile(sessionFile, async () => {
    try {
      const current = await lstat(sessionFile, { bigint: true });
      if (!current.isFile() || current.dev !== source.dev || current.ino !== source.ino
        || current.size !== source.size || current.mtimeNs !== source.mtimeNs || current.ctimeNs !== source.ctimeNs) {
        throw new SessionHeaderChanged('Session changed during the header patch');
      }
      beforeReplace?.(parseHeaderLine(headerLine, sessionFile));
    } catch (error) {
      // A stale or vetoed header must never become a recovery candidate.
      await unlink(tmpFile).catch(() => {});
      throw error;
    }
    await replaceFile(tmpFile, sessionFile, { mode: 0o600, modeMask: 0o600 });
  });
  return true;
}

/** The header of an open session file, as stored, and the offset of its first message line (-1: none). */
async function readStoredHeader(
  handle: FileHandle,
  sessionFile: string,
): Promise<{ header: Record<string, unknown>; messagesStart: number } | null> {
  const chunks: Buffer[] = [];
  let messagesStart = -1;
  try {
    for (let position = 0; ;) {
      const chunk = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
      if (newline !== -1) {
        chunks.push(chunk.subarray(0, newline));
        messagesStart = position + newline + 1;
        break;
      }
      chunks.push(chunk.subarray(0, bytesRead));
      position += bytesRead;
    }
  } catch (error) {
    debug('[jsonl] Failed to read session header for rewrite:', sessionFile, error);
    return null;
  }

  let header: unknown;
  try {
    header = safeJsonParse(Buffer.concat(chunks).toString('utf-8'));
  } catch (error) {
    debug('[jsonl] Unreadable session header, not rewritten:', sessionFile, error);
    return null;
  }
  if (!header || typeof header !== 'object' || Array.isArray(header)) return null;
  return { header: header as Record<string, unknown>, messagesStart };
}

/**
 * Create a SessionHeader from a StoredSession.
 * Pre-computes messageCount, preview, and lastMessageRole for fast list loading.
 * Uses pickSessionFields() to ensure all persistent fields are included.
 */
export function createSessionHeader(session: StoredSession): SessionHeader {
  return {
    ...pickSessionFields(session),
    // Path conversion for portability
    workspaceRootPath: toPortablePath(session.workspaceRootPath),
    // Override lastUsedAt with current timestamp (save time, not original)
    lastUsedAt: Date.now(),
    // Pre-computed fields
    messageCount: session.messages.length,
    lastMessageRole: extractLastMessageRole(session.messages),
    preview: extractPreview(session.messages),
    tokenUsage: session.tokenUsage,
    lastFinalMessageId: extractLastFinalMessageId(session.messages),
    lastErrorMessageId: extractLastErrorMessageId(session.messages),
  } as SessionHeader;
}

/**
 * Extract the role of the last message for badge display.
 * Only returns roles that are meaningful for UI display (user, assistant, plan, tool, error).
 */
function extractLastMessageRole(messages: StoredMessage[]): SessionHeader['lastMessageRole'] {
  const lastMessage = messages[messages.length - 1];
  if (!lastMessage) return undefined;
  // Map message types to the subset we care about for display
  const role = lastMessage.type;
  if (role === 'user' || role === 'assistant' || role === 'plan' || role === 'tool' || role === 'error') {
    return role;
  }
  return undefined;
}

/**
 * Extract the ID of the last final (non-intermediate) assistant message.
 * Used for unread detection in session list without loading all messages.
 */
function extractLastFinalMessageId(messages: StoredMessage[]): string | undefined {
  // Walk backwards to find the last assistant message that isn't intermediate
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.type === 'assistant' && !msg.isIntermediate) {
      return msg.id;
    }
  }
  return undefined;
}

/**
 * Extract the ID of the latest error message. A failed-status dismissal is keyed to it, so a later
 * error (a new id) shows as failed again. Computed from the messages on every save, which also
 * fills it in for sessions saved before the field existed.
 */
function extractLastErrorMessageId(messages: StoredMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.type === 'error') return msg.id;
  }
  return undefined;
}

// Search each remaining suffix at most once when a closing delimiter is absent.
function stripDelimited(text: string, open: string, close: string, requireContent = false): string {
  const parts: string[] = [];
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf(open, position);
    if (start === -1) break;
    const end = text.indexOf(close, start + open.length);
    if (end === -1) break;
    if (requireContent && end === start + open.length) {
      parts.push(text.slice(position, end + close.length));
    } else {
      parts.push(text.slice(position, start));
    }
    position = end + close.length;
  }
  parts.push(text.slice(position));
  return parts.join('');
}

/** Extract a normalized plain-text preview from the first user message, up to 150 characters. */
function extractPreview(messages: StoredMessage[]): string | undefined {
  const firstUserMessage = messages.find(m => m.type === 'user');
  if (!firstUserMessage?.content) return undefined;

  // Sanitize: strip special blocks, tags, and bracket mentions, normalize whitespace
  const withoutEdits = stripDelimited(firstUserMessage.content, '<edit_request>', '</edit_request>');
  const withoutTags = stripDelimited(withoutEdits, '<', '>', true).replace(/[<>]/g, '');
  const withoutNamedMentions = withoutTags
    .replace(/\[skill:(?:[\w-]+:)?[\w-]+\]/g, '')   // Strip [skill:...] mentions
    .replace(/\[source:[\w-]+\]/g, '');             // Strip [source:...] mentions
  const withoutFileMentions = stripDelimited(stripDelimited(withoutNamedMentions, '[file:', ']', true), '[folder:', ']', true);
  const sanitized = withoutFileMentions
    .replace(/\s+/g, ' ')        // Collapse whitespace (including newlines)
    .trim();

  return sanitized.substring(0, 150) || undefined;
}

/**
 * Async version of readSessionHeader for parallel I/O off the main thread.
 * Uses fs/promises so reads run on the libuv threadpool.
 *
 * Resilience (see #1113): a `stat` pre-check skips cloud-evicted files without
 * opening them, and the whole operation is wrapped in a per-file timeout
 * backstop. The inner read never rejects (errors resolve to `null`); if the
 * backstop fires, the abandoned read still settles and closes its own handle in
 * the background, so there is no descriptor leak and no unhandled rejection.
 */
export async function readSessionHeaderAsync(
  sessionFile: string,
  opts?: { timeoutMs?: number },
): Promise<SessionHeader | null> {
  const timeoutMs = opts?.timeoutMs ?? SESSION_HEADER_READ_TIMEOUT_MS;

  const read: Promise<SessionHeader | null> = (async () => {
    try {
      // Skip cloud-evicted files without opening them (see isLikelyEvicted).
      if (isLikelyEvicted(await stat(sessionFile))) {
        debug('[jsonl] Skipping cloud-evicted session header (async):', sessionFile);
        return null;
      }

      const handle = await open(sessionFile, 'r');
      try {
        return parseHeaderLine(await readFirstLineAsync(handle), sessionFile);
      } finally {
        await handle.close().catch(() => { /* already closed / gone */ });
      }
    } catch (error) {
      debug('[jsonl] Failed to read session header async:', sessionFile, error);
      return null;
    }
  })();

  try {
    return await withTimeout(read, timeoutMs, `Session header read timed out after ${timeoutMs}ms: ${sessionFile}`);
  } catch (error) {
    // Backstop fired. `read` keeps running, resolves to null on its own, and
    // closes its handle — nothing to clean up here beyond logging.
    debug('[jsonl] Session header read timed out:', sessionFile, error);
    return null;
  }
}

/**
 * Read only messages from a JSONL file (skips header).
 * Used for lazy loading when session is selected.
 * Resilient to corrupted/truncated lines (skips them instead of failing entirely).
 */
export function readSessionMessages(sessionFile: string): StoredMessage[] {
  try {
    const content = readFileSync(sessionFile, 'utf-8');
    const lines = content.split('\n').filter(Boolean);
    // Skip first line (header), expand session path tokens, parse rest as messages resiliently
    const sessionDir = dirname(sessionFile);
    const expandedLines = lines.slice(1).map(line => expandSessionPath(line, sessionDir));
    return parseMessagesResilient(expandedLines);
  } catch (error) {
    debug('[jsonl] Failed to read session messages:', sessionFile, error);
    return [];
  }
}

/**
 * Parse message lines resiliently: skip lines that fail JSON.parse
 * (e.g. truncated by a crash mid-write) rather than losing all messages.
 */
function parseMessagesResilient(lines: string[]): StoredMessage[] {
  const messages: StoredMessage[] = [];
  for (const line of lines) {
    try {
      // Files written before `resizedBase64` was dropped still carry it; nothing reads it (see strip-resized-base64.ts)
      messages.push(stripResizedBase64InPlace(JSON.parse(line) as StoredMessage));
    } catch {
      // Corrupted/truncated line (likely from a crash during write).
      // Skip it and continue — losing one message is better than losing all.
      debug('[jsonl] Skipping corrupted message line (truncated?):', line.substring(0, 100));
    }
  }
  return messages;
}
