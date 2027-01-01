/**
 * McpClientPool.ensureConnected: single-source connect/reconnect semantics —
 * connect once, no-op on unchanged config, reconnect on credential change,
 * and the local-MCP gate for stdio configs (same gate sync() applies).
 */

import { describe, test, expect } from 'bun:test';
import { McpClientPool } from '../mcp-pool.ts';
import type { PoolClient } from '../client.ts';
import type { SdkMcpServerConfig } from '../../agent/backend/types.ts';

class TestPool extends McpClientPool {
  connectCalls: Array<{ slug: string; config: SdkMcpServerConfig }> = [];
  closedSlugs: string[] = [];

  override async connect(slug: string, config: SdkMcpServerConfig): Promise<void> {
    this.connectCalls.push({ slug, config });
    const self = this;
    const fake: PoolClient = {
      listTools: async () => [],
      callTool: async () => ({ content: [] }),
      close: async () => { self.closedSlugs.push(slug); },
    };
    await this.registerClient(slug, fake);
    this.activeConfigs.set(slug, config);
  }
}

function httpConfig(token: string): SdkMcpServerConfig {
  return { type: 'http', url: 'https://mcp.example.test/mcp', headers: { Authorization: `Bearer ${token}` } };
}

test('newer desired configuration wins while an older source is enumerating tools', async () => {
  let finishOld!: () => void;
  let oldStarted!: () => void;
  const oldWaiting = new Promise<void>(resolve => { oldStarted = resolve; });
  const oldConfig = httpConfig('old-fixture');
  const newConfig = httpConfig('new-fixture');
  let oldClosed = 0;
  class RacingPool extends McpClientPool {
    override async connect(slug: string, config: SdkMcpServerConfig): Promise<void> {
      const isOld = config === oldConfig;
      const client: PoolClient = {
        listTools: async () => {
          if (isOld) {
            oldStarted();
            await new Promise<void>(resolve => { finishOld = resolve; });
          }
          return [{ name: 'read', inputSchema: { type: 'object' } }];
        },
        callTool: async () => ({ content: [{ type: 'text', text: isOld ? 'old' : 'new' }] }),
        close: async () => { if (isOld) oldClosed++; },
      };
      await this.registerClient(slug, client);
      this.activeConfigs.set(slug, config);
    }
  }
  const pool = new RacingPool();
  const older = pool.sync({ docs: oldConfig });
  await oldWaiting;
  expect(await pool.sync({ docs: newConfig })).toEqual([]);
  const current = pool.proxyToolIdentity('mcp__docs__read');
  expect(current).toBeDefined();
  expect((await pool.callTool('mcp__docs__read', {})).content).toBe('new');
  finishOld();
  expect(await older).toEqual(['docs']);
  expect(oldClosed).toBe(1);
  expect(pool.proxyToolIdentity('mcp__docs__read')).toBe(current);
  expect((await pool.callTool('mcp__docs__read', {})).content).toBe('new');
  await pool.disconnectAll();
});

test('a failed newer connection does not revive the superseded configuration', async () => {
  let finishOld!: () => void;
  let oldStarted!: () => void;
  const oldWaiting = new Promise<void>(resolve => { oldStarted = resolve; });
  const oldConfig = httpConfig('old-fixture');
  const newConfig = httpConfig('new-fixture');
  let oldClosed = 0;
  class RacingPool extends McpClientPool {
    override async connect(slug: string, config: SdkMcpServerConfig): Promise<void> {
      const isOld = config === oldConfig;
      await this.registerClient(slug, {
        listTools: async () => {
          if (!isOld) throw new Error('fixture connection failure');
          oldStarted();
          await new Promise<void>(resolve => { finishOld = resolve; });
          return [{ name: 'read', inputSchema: { type: 'object' } }];
        },
        callTool: async () => ({ content: [] }),
        close: async () => { if (isOld) oldClosed++; },
      });
    }
  }
  const pool = new RacingPool();
  const older = pool.sync({ docs: oldConfig });
  await oldWaiting;
  expect(await pool.sync({ docs: newConfig })).toEqual(['docs']);
  finishOld();
  expect(await older).toEqual(['docs']);
  expect(oldClosed).toBe(1);
  expect(pool.isConnected('docs')).toBe(false);
  expect(pool.isProxyTool('mcp__docs__read')).toBe(false);
});

describe('McpClientPool.ensureConnected', () => {
  test('connects an absent source once', async () => {
    const pool = new TestPool();
    await pool.ensureConnected('craft', httpConfig('a'));
    expect(pool.connectCalls.length).toBe(1);
    expect(pool.isConnected('craft')).toBe(true);
  });

  test('is a no-op when already connected with an unchanged config', async () => {
    const pool = new TestPool();
    await pool.ensureConnected('craft', httpConfig('a'));
    await pool.ensureConnected('craft', httpConfig('a'));
    expect(pool.connectCalls.length).toBe(1);
    expect(pool.closedSlugs).toEqual([]);
  });

  test('reconnects when the auth header changed (token refresh)', async () => {
    const pool = new TestPool();
    await pool.ensureConnected('craft', httpConfig('a'));
    await pool.ensureConnected('craft', httpConfig('b'));
    expect(pool.connectCalls.length).toBe(2);
    expect(pool.closedSlugs).toEqual(['craft']);
    expect(pool.isConnected('craft')).toBe(true);
  });

  test('does not touch other pool members', async () => {
    const pool = new TestPool();
    await pool.ensureConnected('one', httpConfig('a'));
    await pool.ensureConnected('two', httpConfig('x'));
    await pool.ensureConnected('one', httpConfig('b')); // reconnect 'one' only
    expect(pool.isConnected('two')).toBe(true);
    expect(pool.closedSlugs).toEqual(['one']);
  });

  test('refuses stdio configs when local MCP is disabled for the workspace', async () => {
    const prev = process.env.CRAFT_LOCAL_MCP_ENABLED;
    process.env.CRAFT_LOCAL_MCP_ENABLED = 'false';
    try {
      const pool = new TestPool({ workspaceRootPath: '/tmp/ws-does-not-exist' });
      const stdio: SdkMcpServerConfig = { type: 'stdio', command: 'echo', args: [] };
      await expect(pool.ensureConnected('local', stdio)).rejects.toThrow(/Local MCP is disabled/);
      expect(pool.connectCalls.length).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.CRAFT_LOCAL_MCP_ENABLED;
      else process.env.CRAFT_LOCAL_MCP_ENABLED = prev;
    }
  });
});
