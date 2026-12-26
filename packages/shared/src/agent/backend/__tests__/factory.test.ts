/**
 * Tests for Agent Factory
 *
 * Verifies:
 * - Provider detection from auth type
 * - Backend creation for different providers
 * - LLM connection type mapping
 * - Available providers list
 */
import { describe, it, expect, beforeEach } from 'bun:test';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  detectProvider,
  createBackend,
  createAgent,
  fetchBackendModels,
  getAvailableProviders,
  initializeBackendHostRuntime,
  isProviderAvailable,
  connectionTypeToProvider,
  connectionAuthTypeToBackendAuthType,
  providerTypeToAgentProvider,
  resolveModelForProvider,
  resolveSetupTestConnectionHint,
  createBackendFromConnection,
  createBackendFromResolvedContext,
  testBackendConnection,
  validateStoredBackendConnection,
} from '../factory.ts';
import type { BackendConfig } from '../types.ts';
import type { Workspace, LlmConnection } from '../../../config/storage.ts';
import type { SessionConfig as Session } from '../../../sessions/storage.ts';
import { ClaudeAgent } from '../../claude-agent.ts';
import { PiAgent } from '../../pi-agent.ts';
import { NativeCodexAgent, setNativeCodexHost } from '../../native-codex-agent.ts';

const TEST_CODEX_HOST = { executable: '/nonexistent/codex', profileDir: '/nonexistent/profile', pathDirs: [], disabledFeatures: [] };
import { isValidProviderAuthCombination } from '../../../config/llm-connections.ts';

// Test helpers
function createTestWorkspace(): Workspace {
  return {
    id: 'test-workspace',
    name: 'Test Workspace',
    slug: 'workspace',
    rootPath: '/test/workspace',
    createdAt: Date.now(),
  };
}

function createTestSession(): Session {
  return {
    id: 'test-session',
    name: 'Test Session',
    workspaceRootPath: '/test/workspace',
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    permissionMode: 'ask',
  };
}

function createTestConfig(overrides: Partial<BackendConfig> = {}): BackendConfig {
  return {
    provider: 'anthropic',
    workspace: createTestWorkspace(),
    session: createTestSession(),
    isHeadless: true, // Prevent config watchers from starting
    ...overrides,
  };
}

describe('detectProvider', () => {
  describe('Anthropic authentication types', () => {
    it('should return anthropic for api_key', () => {
      expect(detectProvider('api_key')).toBe('anthropic');
    });

    it('should return anthropic for oauth_token', () => {
      expect(detectProvider('oauth_token')).toBe('anthropic');
    });
  });

  describe('Unknown authentication types', () => {
    it('should default to anthropic for unknown types', () => {
      expect(detectProvider('unknown')).toBe('anthropic');
      expect(detectProvider('')).toBe('anthropic');
    });
  });
});

describe('createBackend / createAgent', () => {
  describe('Anthropic provider', () => {
    it('should create ClaudeAgent for anthropic provider', () => {
      const config = createTestConfig({ provider: 'anthropic' });
      const agent = createBackend(config);

      expect(agent).toBeInstanceOf(ClaudeAgent);
    });
  });

  describe('Pi provider', () => {
    it('should create PiAgent for pi provider', () => {
      const config = createTestConfig({ provider: 'pi' });
      const agent = createBackend(config);

      expect(agent).toBeInstanceOf(PiAgent);
    });
  });

  describe('Unknown provider', () => {
    it('should throw for unknown provider', () => {
      const config = createTestConfig({ provider: 'unknown' as any });

      expect(() => createBackend(config)).toThrow('Unknown provider: unknown');
    });
  });

  describe('createAgent alias', () => {
    it('should be an alias for createBackend', () => {
      expect(createAgent).toBe(createBackend);
    });
  });
});

describe('native Codex routing', () => {
  const connection: LlmConnection = {
    slug: 'codex-test', name: 'Native Codex', providerType: 'codex', authType: 'none', createdAt: 1,
    defaultModel: 'codex/auto', models: ['codex/auto'],
  };

  it('uses only the native runtime, and fails closed when it is unavailable', async () => {
    let openCount = 0;
    const hostRuntime = { appRootPath: process.cwd(), isPackaged: false };
    const create = () => createBackendFromResolvedContext({
      context: {
        connection, provider: providerTypeToAgentProvider(connection.providerType),
        authType: 'none', resolvedModel: resolveModelForProvider('codex', 'pi/gpt-6.2-sol', connection),
        capabilities: { needsHttpPoolServer: false },
      },
      coreConfig: createTestConfig(),
      hostRuntime,
    });
    try {
      // Availability follows the bundled runtime only (no feature flag).
      setNativeCodexHost(undefined);
      expect(isProviderAvailable('codex')).toBe(false);
      expect(create).toThrow('The Codex runtime is not available on this server.');
      setNativeCodexHost(TEST_CODEX_HOST);
      expect(isProviderAvailable('codex')).toBe(true);
      const agent = create();
      try {
        expect(agent).toBeInstanceOf(NativeCodexAgent);
        expect(agent.getModel()).toBe('codex/auto');
      } finally {
        agent.destroy();
      }
      expect(await testBackendConnection({
        provider: 'codex', apiKey: '', model: 'codex/auto', hostRuntime,
      })).toEqual({ success: false, error: 'Native Codex does not support API key connection tests.' });
      expect(openCount).toBe(0);
    } finally {
      setNativeCodexHost(undefined);
    }
  });

  it('resolves new sessions to the native default without moving a pinned Pi session or workspace override', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'craft-codex-routing-'));
    const rootPath = join(configDir, 'workspace');
    mkdirSync(rootPath);
    const workspace = { id: 'ws', name: 'Test Workspace', slug: 'ws', rootPath, createdAt: 1 };
    writeFileSync(join(rootPath, 'config.json'), JSON.stringify(workspace));
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      workspaces: [workspace], activeWorkspaceId: 'ws', activeSessionId: null,
      defaultLlmConnection: connection.slug,
      llmConnections: [connection, {
        slug: 'pi-subscription', name: 'Pi ChatGPT', providerType: 'pi', authType: 'oauth', piAuthProvider: 'openai-codex',
        defaultModel: 'pi/gpt-6.2-astra', models: ['pi/gpt-6.2-astra', 'pi/gpt-6.2-sol'], createdAt: 2,
      }, {
        slug: 'claude-api', name: 'Claude API', providerType: 'anthropic', authType: 'api_key',
        defaultModel: 'claude-sonnet-4-6', createdAt: 3,
      }],
    }));
    const result = Bun.spawnSync([process.execPath, '--eval', `
      import { resolveBackendContext, validateStoredBackendConnection } from ${JSON.stringify(new URL('../factory.ts', import.meta.url).href)};
      const routes = [
        resolveBackendContext({}),
        resolveBackendContext({ sessionConnectionSlug: 'pi-subscription', managedModel: 'pi/gpt-6.2-sol' }),
        resolveBackendContext({ workspaceDefaultConnectionSlug: 'claude-api' }),
      ];
      const unavailable = await validateStoredBackendConnection({ slug: 'codex-test', hostRuntime: { appRootPath: process.cwd(), isPackaged: false } });
      let missing;
      try { resolveBackendContext({ sessionConnectionSlug: 'deleted-native-slug', managedModel: 'codex/auto' }); }
      catch (error) { missing = error.message; }
      console.log(JSON.stringify({ routes: routes.map(({ provider, authType, resolvedModel }) => [provider, authType, resolvedModel]), unavailable, missing }));
    `], { env: { ...process.env, CRAFT_CONFIG_DIR: configDir } });
    expect(result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString())).toEqual({
      routes: [['codex', 'none', 'codex/auto'], ['pi', 'oauth', 'pi/gpt-6.2-sol'], ['anthropic', 'api_key', 'claude-sonnet-4-6']],
      unavailable: { success: false, error: 'The Codex runtime is not available on this server.' },
      missing: 'Native Codex connection not found: deleted-native-slug',
    });
  });

  it('does not send native model IDs to Pi from a stale preference', () => {
    expect(resolveModelForProvider('pi', 'codex/auto', {
      ...connection, providerType: 'pi', defaultModel: 'pi/gpt-6.2-sol', models: ['pi/gpt-6.2-sol'],
    })).toBe('pi/gpt-6.2-sol');
  });
});

describe('getAvailableProviders', () => {
  it('should return anthropic and pi', () => {
    const providers = getAvailableProviders();

    expect(providers).toContain('anthropic');
    expect(providers).toContain('pi');
    expect(providers).toContain('antigravity');
    expect(providers).toContain('muse');
  });
});

describe('isProviderAvailable', () => {
  it('should return true for anthropic', () => {
    expect(isProviderAvailable('anthropic')).toBe(true);
  });

  it('should return true for pi', () => {
    expect(isProviderAvailable('pi')).toBe(true);
  });

  it('should return false for unknown provider', () => {
    expect(isProviderAvailable('unknown' as any)).toBe(false);
  });
});

describe('connectionTypeToProvider', () => {
  it('should map anthropic type to anthropic provider', () => {
    expect(connectionTypeToProvider('anthropic')).toBe('anthropic');
  });

  it('should map openai type to pi provider (legacy routing)', () => {
    expect(connectionTypeToProvider('openai')).toBe('pi');
  });

  it('should map openai-compat type to pi provider (legacy routing)', () => {
    expect(connectionTypeToProvider('openai-compat')).toBe('pi');
  });

  it('should default to anthropic for unknown types', () => {
    expect(connectionTypeToProvider('unknown' as any)).toBe('anthropic');
  });
});

describe('connectionAuthTypeToBackendAuthType (legacy)', () => {
  it('should map api_key to api_key', () => {
    expect(connectionAuthTypeToBackendAuthType('api_key')).toBe('api_key');
  });

  it('should pass through oauth', () => {
    expect(connectionAuthTypeToBackendAuthType('oauth')).toBe('oauth');
  });

  it('should map none to undefined', () => {
    expect(connectionAuthTypeToBackendAuthType('none')).toBeUndefined();
  });
});

describe('providerTypeToAgentProvider', () => {
  it('routes host-managed providers to their own backends', () => {
    for (const provider of ['antigravity', 'muse'] as const) {
      expect(providerTypeToAgentProvider(provider)).toBe(provider);
      expect(isValidProviderAuthCombination(provider, 'none')).toBe(true);
      expect(isValidProviderAuthCombination(provider, 'api_key')).toBe(false);
      expect(() => createBackend(createTestConfig({ provider, providerType: provider, authType: 'api_key' }))).toThrow();
      const backend = createBackend(createTestConfig({ provider, providerType: provider, authType: 'none' }));
      expect(backend.supportsBranching).toBe(false);
      backend.destroy();
    }
  });
  it('refuses unknown persisted provider types instead of routing them to Claude', () => {
    expect(() => providerTypeToAgentProvider('unrecognized' as never)).toThrow('Unknown LLM provider type');
  });
  describe('Anthropic SDK providers', () => {
    it('should map anthropic to anthropic', () => {
      expect(providerTypeToAgentProvider('anthropic')).toBe('anthropic');
    });
  });

  describe('Pi SDK providers', () => {
    it('should map pi to pi', () => {
      expect(providerTypeToAgentProvider('pi')).toBe('pi');
    });

    it('should map pi_compat to pi', () => {
      expect(providerTypeToAgentProvider('pi_compat')).toBe('pi');
    });
  });
});

// ============================================================
// Provider-Auth Validation Tests
// ============================================================

describe('isValidProviderAuthCombination', () => {
  describe('Anthropic provider', () => {
    it('should accept api_key auth', () => {
      expect(isValidProviderAuthCombination('anthropic', 'api_key')).toBe(true);
    });

    it('should accept oauth auth', () => {
      expect(isValidProviderAuthCombination('anthropic', 'oauth')).toBe(true);
    });

    it('should reject api_key_with_endpoint auth', () => {
      expect(isValidProviderAuthCombination('anthropic', 'api_key_with_endpoint')).toBe(false);
    });

    it('should reject none auth', () => {
      expect(isValidProviderAuthCombination('anthropic', 'none')).toBe(false);
    });
  });

  describe('Pi provider', () => {
    it('should accept api_key auth', () => {
      expect(isValidProviderAuthCombination('pi', 'api_key')).toBe(true);
    });

    it('should accept oauth auth', () => {
      expect(isValidProviderAuthCombination('pi', 'oauth')).toBe(true);
    });

    it('should accept none auth', () => {
      expect(isValidProviderAuthCombination('pi', 'none')).toBe(true);
    });
  });

  describe('Pi compat provider', () => {
    it('should accept api_key_with_endpoint auth', () => {
      expect(isValidProviderAuthCombination('pi_compat', 'api_key_with_endpoint')).toBe(true);
    });

    it('should accept none auth (for local models like Ollama)', () => {
      expect(isValidProviderAuthCombination('pi_compat', 'none')).toBe(true);
    });
  });

});

describe('phase4 backend abstraction APIs', () => {
  it('initializeBackendHostRuntime bootstraps without throwing in dev runtime', () => {
    expect(() => initializeBackendHostRuntime({
      hostRuntime: {
        appRootPath: process.cwd(),
        isPackaged: false,
      },
    })).not.toThrow();
  });

  // Skip: resolveClaudeCliPath finds the CLI via node_modules traversal even from dist/, so this
  // only fails in a truly isolated packaged environment, not in the dev monorepo.
  it.skip('initializeBackendHostRuntime throws for dist-style host root in dev', () => {
    expect(() => initializeBackendHostRuntime({
      hostRuntime: {
        appRootPath: join(process.cwd(), 'apps', 'electron', 'dist'),
        isPackaged: false,
      },
    })).toThrow('Claude Code SDK not found');
  });

  it('resolveSetupTestConnectionHint maps provider/baseUrl/piAuthProvider correctly', () => {
    expect(resolveSetupTestConnectionHint({
      provider: 'anthropic',
      baseUrl: 'https://api.example.com',
    })).toEqual({ providerType: 'pi_compat' });

    expect(resolveSetupTestConnectionHint({
      provider: 'anthropic',
      baseUrl: '',
    })).toEqual({ providerType: 'anthropic' });

    expect(resolveSetupTestConnectionHint({
      provider: 'pi',
      piAuthProvider: 'openai-codex',
    })).toEqual({ providerType: 'pi', piAuthProvider: 'openai-codex' });

    expect(resolveSetupTestConnectionHint({
      provider: 'pi',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      customEndpoint: { api: 'openai-completions' },
    })).toEqual({ providerType: 'pi_compat', piAuthProvider: 'openai', customEndpoint: { api: 'openai-completions' } });

    expect(resolveSetupTestConnectionHint({
      provider: 'pi',
      baseUrl: 'https://my-anthropic-proxy.internal/v1',
      customEndpoint: { api: 'anthropic-messages' },
    })).toEqual({ providerType: 'pi_compat', piAuthProvider: 'anthropic', customEndpoint: { api: 'anthropic-messages' } });
  });

  it('fetchBackendModels dispatches for pi provider', async () => {
    const connection: LlmConnection = {
      slug: 'pi-test',
      name: 'Pi Test',
      providerType: 'pi',
      authType: 'none',
      createdAt: Date.now(),
    };

    const result = await fetchBackendModels({
      connection,
      credentials: {},
      hostRuntime: {
        appRootPath: process.cwd(),
        isPackaged: false,
      },
    });

    expect(result.models.length).toBeGreaterThan(0);
  });

  it('validateStoredBackendConnection returns not found for unknown slug', async () => {
    const result = await validateStoredBackendConnection({
      slug: '__missing-connection__',
      hostRuntime: {
        appRootPath: process.cwd(),
        isPackaged: false,
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('Connection not found');
  });

  it('testBackendConnection keeps required model argument and validates key presence', async () => {
    const result = await testBackendConnection({
      provider: 'anthropic',
      apiKey: '   ',
      model: 'claude-sonnet-4-6',
      hostRuntime: {
        appRootPath: process.cwd(),
        isPackaged: false,
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('API key is required');
  });
});

describe('resolveModelForProvider', () => {
  it('falls back to the Pi connection default when a normalized stale model is not in the connection list', () => {
    const connection = {
      providerType: 'pi',
      defaultModel: 'pi/claude-opus-4-7',
      models: ['pi/claude-opus-4-7', 'pi/claude-sonnet-4-6'],
    } as unknown as LlmConnection;

    expect(resolveModelForProvider('pi', 'pi/claude-opus-4-6', connection)).toBe('pi/claude-opus-4-7');
  });
});

describe('ClaudeAgent model switching', () => {
  it('setModel updates getModel (regression: setModel used to write config.model but getModel reads _model)', () => {
    const agent = createBackend(createTestConfig({ provider: 'anthropic', model: 'claude-opus-4-7' }));

    expect(agent.getModel()).toBe('claude-opus-4-7');

    agent.setModel('claude-sonnet-4-6');

    expect(agent.getModel()).toBe('claude-sonnet-4-6');
  });
});

describe('createBackend hands the whole config to the agent', () => {
  // Regression: ClaudeAgent rebuilt its config from a hand-copied field list, which dropped every
  // field added to BackendConfig later. Coding mode (agentProfile), the 1M-context toggle, the
  // compaction window and oversized-image resizing never reached Claude sessions.
  const onImageResize = async () => null;
  const fields: Partial<BackendConfig> = {
    agentProfile: 'coding',
    enable1MContext: false,
    autoCompactWindow: 200_000,
    onImageResize,
  };

  for (const provider of ['anthropic', 'pi'] as const) {
    it(`${provider}: every field reaches the agent`, () => {
      const agent = createBackend(createTestConfig({ provider, ...fields }));
      expect(agent.getAgentProfile()).toBe('coding');
      const { config } = agent as unknown as { config: BackendConfig };
      for (const [key, value] of Object.entries(fields)) {
        expect(config[key as keyof BackendConfig]).toBe(value);
      }
    });
  }
});
