import { describe, expect, it } from 'bun:test';
import { NativeAgent } from '../native-agent.ts';
import type { BackendConfig } from '../types.ts';
import type { NativeTurn } from '../native/types.ts';

const config = (sdkSessionId?: string): BackendConfig => ({
  provider: 'anthropic', isHeadless: true,
  workspace: { id: 'test', slug: 'test', name: 'Test', rootPath: '/test/workspace', createdAt: 0 },
  session: { id: 'test', workspaceRootPath: '/test/workspace', createdAt: 0, lastUsedAt: 0, sdkSessionId },
});

describe('native agent', () => {
  it('direct Windows prompts skip Hub history, skills and host context', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
    for (const provider of ['muse', 'antigravity'] as const) {
    const prompts: string[] = [];
    const agent = new NativeAgent({ ...config(),
      getTransferredSessionSummary: () => 'synthetic unrelated history',
      getNativeTurnAuthority: signal => {
        const base = { workspaceId: 'test', workspaceRoot: 'C:\\workspace', attachmentId: 'attached',
          policyGeneration: 'test', signal, isCurrent: () => !signal.aborted };
        return { ...base, windowsDirect: { ...base, provider, operation: 'turn', privacy: 'public', sessionId: 'test' } };
      },
    }, provider, async (_, turn) => { prompts.push(turn.prompt); });
    agent.setPermissionMode('allow-all');
    for await (const _ of agent.chat('user message', undefined, {
      windowsDirectSelected: true,
      sessionContext: 'synthetic host-only context', turnContext: 'synthetic hidden instructions',
    })) { /* drain */ }
    for await (const _ of agent.chat('retry', undefined, { windowsDirectSelected: true, isRetry: true })) { /* drain */ }
    expect(prompts).toEqual(['user message']);
    agent.destroy();
    }
    } finally { Object.defineProperty(process, 'platform', { value: platform, configurable: true }); }
  });
  it('keeps selected direct turns out of fallback when authority is absent or revoked after lookup', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      for (const provider of ['muse', 'antigravity'] as const) {
        let calls = 0;
        const folders = Promise.withResolvers<string[]>();
        const entered = Promise.withResolvers<void>();
        const agent = new NativeAgent({ ...config(), getPrivateToolFolders: () => { entered.resolve(); return folders.promise; },
          getNativeTurnAuthority: () => undefined }, provider, async () => { calls++; });
        agent.setPermissionMode('allow-all');
        const stream = agent.chat('hello', undefined, { windowsDirectSelected: true });
        const next = stream.next();
        await entered.promise;
        await agent.abort();
        folders.resolve([]);
        const events = [await next];
        for await (const event of stream) events.push({ done: false, value: event });
        expect(calls).toBe(0);
        expect(events.some(event => event.value?.type === 'error')).toBe(true);
        agent.destroy();
        const missing = new NativeAgent({ ...config(), getNativeTurnAuthority: () => undefined }, provider, async () => { calls++; });
        missing.setPermissionMode('allow-all');
        const errors = [];
        for await (const event of missing.chat('hello', undefined, { windowsDirectSelected: true })) errors.push(event);
        expect(calls).toBe(0);
        expect(errors.some(event => event.type === 'error')).toBe(true);
        missing.destroy();
      }
    } finally { Object.defineProperty(process, 'platform', { value: platform, configurable: true }); }
  });
  it('denies an awaited direct approval when the attachment is revoked', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      for (const provider of ['muse', 'antigravity'] as const) {
        const attachment = new AbortController();
        const prompted = Promise.withResolvers<string>(), answer = Promise.withResolvers<boolean>();
        const agent = new NativeAgent({ ...config(), getNativeTurnAuthority: () => {
          const base = { workspaceId: 'test', workspaceRoot: 'C:\\workspace', attachmentId: 'a', policyGeneration: 'p',
            signal: attachment.signal, isCurrent: () => !attachment.signal.aborted };
          return { ...base, windowsDirect: { ...base, provider, operation: 'turn', privacy: 'public', sessionId: 'test', approvalIdentity: 'fixture' } };
        } }, provider, async (_provider, turn) => { answer.resolve(await turn.approve('edit', { path: 'file' })); });
        agent.setPermissionMode('allow-all');
        agent.onPermissionRequest = request => prompted.resolve(request.requestId);
        const stream = agent.chat('hello', undefined, { windowsDirectSelected: true });
        const next = stream.next();
        const id = await prompted.promise;
        attachment.abort();
        agent.respondToPermission(id, true);
        expect(await answer.promise).toBe(false);
        await next;
        await stream.return(undefined);
        agent.destroy();
      }
    } finally { Object.defineProperty(process, 'platform', { value: platform, configurable: true }); }
  });
  it('keeps private folders without requesting Windows authority on other platforms', async () => {
    if (process.platform === 'win32') return;
    let seen: NativeTurn | undefined, called = false;
    const agent = new NativeAgent({ ...config(), getPrivateToolFolders: async () => ['private'],
      getNativeTurnAuthority: () => { called = true; return undefined; } }, 'muse', async (_provider, turn) => { seen = turn; });
    agent.setPermissionMode('allow-all');
    for await (const _event of agent.chat('hello')) { /* drain */ }
    expect(called).toBe(false);
    expect(seen?.authority).toBeUndefined();
    expect(seen?.privateFolders).toEqual(['private']);
    agent.destroy();
  });

  it('refuses non-execute mode before starting a turn', async () => {
    let calls = 0;
    const agent = new NativeAgent(config(), 'muse', async () => { calls++; });
    agent.setPermissionMode('ask');
    const events = [];
    for await (const event of agent.chat('hello')) events.push(event);
    expect(calls).toBe(0);
    expect(events.some(event => event.type === 'error')).toBe(true);
    agent.destroy();
  });

  it('does not resume another provider and refuses unrecognized approvals', async () => {
    let seen: NativeTurn | undefined;
    let stored: string | undefined;
    const agent = new NativeAgent({ ...config('antigravity:old'), onSdkSessionIdUpdate: id => { stored = id; } }, 'muse', async (_provider, turn) => {
      seen = turn;
      expect(await turn.approve('unknown', {})).toBe(false);
      turn.onSession('new');
    });
    agent.setPermissionMode('allow-all');
    for await (const _event of agent.chat('hello')) { /* drain */ }
    expect(seen?.sessionId).toBeUndefined();
    expect(stored).toBe('muse:new');
    agent.destroy();
  });

  it('binds one-time approval to the current request and rejects persistent consent', async () => {
    const decisions: boolean[] = [];
    const agent = new NativeAgent(config(), 'antigravity', async (_provider, turn) => {
      for (const tool of ['edit', 'execute']) decisions.push(await turn.approve(tool, { path: 'example' }));
    });
    const remember: (boolean | undefined)[] = [];
    agent.onPermissionRequest = request => {
      remember.push(request.canRemember);
      agent.respondToPermission('wrong-id', true);
      agent.respondToPermission(request.requestId, true, request.toolName === 'execute');
    };
    agent.setPermissionMode('allow-all');
    for await (const _event of agent.chat('hello')) { /* drain */ }
    expect(decisions).toEqual([true, false]);
    expect(remember).toEqual([false, false]);
    agent.destroy();
  });

  it('aborts an active turn when mode becomes restricted', async () => {
    let seen: NativeTurn | undefined;
    const agent = new NativeAgent(config(), 'muse', async (_provider, turn) => {
      seen = turn;
      await new Promise<void>(resolve => turn.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    agent.setPermissionMode('allow-all');
    const stream = agent.chat('hello');
    const result = stream.next();
    while (!seen) await new Promise(resolve => setTimeout(resolve, 0));
    agent.setPermissionMode('safe');
    expect(seen.signal.aborted).toBe(true);
    await result;
    await stream.return(undefined);
    agent.destroy();
  });

  it('denies a pending approval and ignores a late response after cancellation', async () => {
    const prompted = Promise.withResolvers<string>();
    const decision = Promise.withResolvers<boolean>();
    const agent = new NativeAgent(config(), 'antigravity', async (_provider, turn) => {
      decision.resolve(await turn.approve('read', { path: 'example' }));
    });
    agent.onPermissionRequest = request => prompted.resolve(request.requestId);
    agent.setPermissionMode('allow-all');
    const stream = agent.chat('hello');
    const next = stream.next();
    const requestId = await prompted.promise;

    await agent.abort();
    agent.respondToPermission(requestId, true);

    expect(await decision.promise).toBe(false);
    await next;
    await stream.return(undefined);
    agent.destroy();
  });

  it('resumes only its own provider and surfaces service failure', async () => {
    let resumed: string | undefined;
    const agent = new NativeAgent(config('muse:existing'), 'muse', async (_provider, turn) => {
      resumed = turn.sessionId;
      throw new Error('sensitive provider details');
    });
    agent.setPermissionMode('allow-all');
    const events = [];
    for await (const event of agent.chat('hello')) events.push(event);
    expect(resumed).toBe('existing');
    expect(agent.getSessionId()).toBe('muse:existing');
    expect(events.some(event => event.type === 'error' && !event.message.includes('sensitive'))).toBe(true);
    agent.destroy();
  });
});
