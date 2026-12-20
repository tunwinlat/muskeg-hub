import { mkdir, open, unlink, rmdir, realpath } from 'node:fs/promises';
import { linkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StoredMessage } from '@craft-agent/core/types';
import type { SdkRecoveryDiscovery } from './sdk-recovery-discovery.ts';
import type { SessionConfig, StoredSession } from './types.ts';
import { ensureSessionsDir, generateSessionId } from './storage.ts';
import { createSessionHeader, makeSessionPathPortable } from './jsonl.ts';
import { isValidSessionId } from './validation.ts';

type Candidate = Omit<Extract<SdkRecoveryDiscovery, { outcome: 'candidate' }>, 'privacyEvidence'>;

/** Safe to send to the client: contains no transcript content or source identifiers. */
export function previewSdkRecovery(messages: readonly StoredMessage[], incompleteTail: boolean): { messageCount: number; lastActivity: number | null; incompleteTail: boolean } {
  let lastActivity: number | null = null;
  for (const { timestamp } of messages) if (typeof timestamp === 'number' && Number.isFinite(timestamp) && (lastActivity === null || timestamp > lastActivity)) lastActivity = timestamp;
  return { messageCount: messages.length, lastActivity, incompleteTail };
}

/** Candidate and messages must come from discovery and transcript conversion, never client paths. */
export async function persistSdkRecovery(workspaceRoot: string, candidate: Candidate, messages: StoredMessage[], options?: { generateId?: () => string; beforePublish?: (id: string, config: SessionConfig) => void; onPublished?: (config: SessionConfig) => void }): Promise<SessionConfig> {
  if (!messages.length) throw new Error('Transcript contains no recoverable messages');
  const root = await realpath(workspaceRoot);
  const sessions = ensureSessionsDir(root);
  if (await realpath(sessions) !== join(root, 'sessions')) throw new Error('Invalid sessions directory');
  let id = '';
  let dir = '';
  for (let attempt = 0; attempt < 100; attempt++) {
    id = options?.generateId?.() ?? generateSessionId(workspaceRoot);
    if (!isValidSessionId(id)) throw new Error('Invalid generated session ID');
    dir = join(sessions, id);
    try { await mkdir(dir, { mode: 0o700 }); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; dir = ''; }
  }
  if (!dir) throw new Error('Unable to allocate recovery session');
  const createdSubdirs: string[] = [];
  let temp: string | undefined;
  let published = false;
  let tempCreated = false;
  try {
  for (const subdir of ['plans', 'attachments', 'long_responses', 'data', 'downloads']) { await mkdir(join(dir, subdir), { mode: 0o700 }); createdSubdirs.push(subdir); }
  const now = Date.now();
  const times = messages.map(message => message.timestamp).filter((time): time is number => typeof time === 'number' && Number.isFinite(time));
  const earliest = times.reduce((value, time) => Math.min(value, time), Infinity);
  const firstUser = messages.find(message => message.type === 'user' && message.content.trim());
  const derivedName = firstUser?.content.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || undefined;
  const session: StoredSession = {
    id, workspaceRootPath: root, sdkCwd: dir, createdAt: candidate.createdAt ?? (earliest === Infinity ? now : earliest), lastUsedAt: candidate.lastUsedAt ?? previewSdkRecovery(messages, false).lastActivity ?? now,
    name: candidate.name ?? derivedName,
    isPrivate: candidate.isPrivate !== false,
    recoveredFrom: { sessionId: candidate.sessionId, sdkSessionId: candidate.sdkSessionId, sdkCwd: candidate.sdkCwd, recoveryNonce: randomUUID() },
    messages, tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 },
  };
  const lines = [createSessionHeader(session), ...messages].map(value => makeSessionPathPortable(JSON.stringify(value), dir)).join('\n') + '\n';
  temp = join(dir, `.recovery-${randomUUID()}.tmp`);
  const handle = await open(temp, 'wx', 0o600);
  tempCreated = true;
  try { await handle.writeFile(lines); await handle.sync(); } finally { await handle.close(); }
  // link is an atomic no-replace publication; a pre-existing destination is never overwritten.
  const { messages: _messages, tokenUsage: _usage, ...config } = session;
  options?.beforePublish?.(id, config);
  linkSync(temp, join(dir, 'session.jsonl'));
  published = true;
  options?.onPublished?.(config);
  await unlink(temp).catch(() => {});
  return config;
  } catch (error) {
    if (!published) {
      if (temp && tempCreated) await unlink(temp).catch(() => {});
      for (const subdir of createdSubdirs.reverse()) await rmdir(join(dir, subdir)).catch(() => {});
      await rmdir(dir).catch(() => {});
    }
    throw error;
  }
}
