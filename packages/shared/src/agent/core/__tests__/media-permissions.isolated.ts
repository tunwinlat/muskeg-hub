/**
 * #32 D7: the media Ask prompt and its "Always allow" key name the model and connection the call
 * will really use, resolved with resolveMediaConnection from the live session info, as execution
 * does. Isolated: it mocks the stored config (connections and the default connection).
 */
import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as actualStorage from '../../../config/storage.ts';
import type { LlmConnection } from '../../../config/llm-connections.ts';

type Conn = Pick<LlmConnection, 'slug' | 'name' | 'mediaModels'>;
let connections: Conn[] = [];
let defaultConnection: string | undefined;

mock.module('../../../config/storage.ts', () => ({
  ...actualStorage,
  getLlmConnection: (slug: string) => connections.find(c => c.slug === slug) ?? null,
  getLlmConnections: () => connections,
  loadStoredConfig: () => ({ llmConnections: connections, defaultLlmConnection: defaultConnection }),
}));

const { mediaInputContextFor, shouldPromptInAskMode } = await import('../pre-tool-use.ts');
const { registerSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } = await import('../../session-scoped-tool-callback-registry.ts');

const SESSION = 'media-resolve-session';
const context = { workspaceRootPath: '/tmp/ws' };
const none = { isCommandWhitelisted: () => false, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => false };
let root: string;
let session: { llmConnection?: string; mediaSelection?: Record<string, { connection: string; model: string }> };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'craft-media-resolve-')));
  mkdirSync(join(root, 'ws'), { recursive: true });
  registerSessionScopedToolCallbacks(SESSION, {
    getSessionInfoFn: () => ({ id: SESSION, name: 's', labels: [], status: 'todo', permissionMode: 'ask', createdAt: 0, isActive: true, ...session }) as never,
  });
});

afterAll(() => {
  unregisterSessionScopedToolCallbacks(SESSION);
  rmSync(root, { recursive: true, force: true });
});

const reset = () => {
  connections = [
    { slug: 'venice', name: 'Venice', mediaModels: [{ id: 'z-image-turbo', role: 'image' }, { id: 'flux-2-pro', role: 'image' }] },
    { slug: 'openai', name: 'OpenAI', mediaModels: [{ id: 'gpt-image-2', role: 'image' }, { id: 'z-image-turbo', role: 'image' }] },
  ];
  defaultConnection = 'venice';
  session = { llmConnection: 'venice' };
};

const prompt = (input: Record<string, unknown>) => {
  const call = { toolName: 'mcp__session__generate_image', input, sessionId: SESSION, workspaceRootPath: join(root, 'ws') };
  return shouldPromptInAskMode(call.toolName, input, none, context, undefined, undefined, undefined, mediaInputContextFor(call))!;
};
const keyOf = (input: Record<string, unknown>) => {
  const remember = prompt(input).remember;
  return remember?.kind === 'command' ? remember.key : '';
};

describe('effective media model from the live session', () => {
  it('names the default model and connection when none is requested', () => {
    reset();
    expect(prompt({ prompt: 'a fox' }).description).toBe('Generate an image · model: z-image-turbo on venice (default for this session) · options: {} — a fox');
  });

  it('re-prompts when the session connection changes (same model id, other provider)', () => {
    reset();
    const before = keyOf({ prompt: 'p' });
    session = { llmConnection: 'openai' };
    expect(prompt({ prompt: 'p' }).description).toContain('model: gpt-image-2 on openai (default for this session)');
    expect(keyOf({ prompt: 'p' })).not.toBe(before);
    // The same model id on another provider is still another key.
    expect(keyOf({ prompt: 'p', model: 'z-image-turbo' })).not.toBe(before);
  });

  it('re-prompts when the default media model changes', () => {
    reset();
    const before = keyOf({ prompt: 'p' });
    connections[0] = { ...connections[0]!, mediaModels: [{ id: 'flux-2-pro', role: 'image' }] };
    expect(prompt({ prompt: 'p' }).description).toContain('model: flux-2-pro on venice');
    expect(keyOf({ prompt: 'p' })).not.toBe(before);
  });

  it('uses the picker choice, as execution does', () => {
    reset();
    session = { llmConnection: 'venice', mediaSelection: { image: { connection: 'openai', model: 'gpt-image-2' } } };
    expect(prompt({ prompt: 'p', model: 'flux-2-pro' }).description).toContain('model: gpt-image-2 on openai (picked in this chat; requested flux-2-pro ignored)');
    expect(keyOf({ prompt: 'p', model: 'flux-2-pro' })).toBe(keyOf({ prompt: 'p' }));
  });

  it('falls back to the requested model when resolution fails (execution fails too)', () => {
    reset();
    expect(prompt({ prompt: 'p', model: 'not-set-up' }).description).toContain('model: not-set-up ·');
    connections = [];
    expect(prompt({ prompt: 'p' }).description).toContain('model: default ·');
  });
});
