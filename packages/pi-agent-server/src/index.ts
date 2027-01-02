#!/usr/bin/env node
/**
 * Pi Agent Server
 *
 * Out-of-process Pi agent server communicating via JSONL over stdio.
 * Wraps @earendil-works/pi-coding-agent SDK and communicates with the main
 * Electron process using a line-delimited JSON protocol.
 *
 * The main process spawns this as a child process. All Pi SDK interactions
 * (session creation, prompting, tool execution, permissions) happen here,
 * with events forwarded back to the main process for UI rendering.
 *
 * This design isolates the Pi SDK's ESM + heavy dependencies into a
 * separate process, avoiding bundling issues in the Electron main process.
 */

import http from 'node:http';
import { createInterface } from 'node:readline';
import { basename, join } from 'node:path';
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';

// Pi SDK
import {
  createAgentSession,
  SessionManager as PiSessionManager,
  ModelRegistry as PiModelRegistry,
  ModelRuntime as PiModelRuntime,
  createReadToolDefinition,
  createBashToolDefinition,
  createEditToolDefinition,
  createWriteToolDefinition,
  createGrepToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type {
  AgentSession,
  AgentSessionEvent,
  AgentToolResult,
  CreateAgentSessionOptions,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';

// Pi AI types
import { InMemoryCredentialStore, InMemoryModelsStore, validateToolArguments } from '@earendil-works/pi-ai';
import type { TextContent as PiTextContent } from '@earendil-works/pi-ai';

// Pre-register the Bedrock provider module so the Pi SDK doesn't attempt a
// dynamic import of "./amazon-bedrock.js" — which fails in the bundled output
// because bun collapses everything into a single file.
// pi-ai is deduped (single hoisted copy), so one registration covers both
// pi-ai and pi-agent-core module scopes.
import { setBedrockProviderModule } from '@earendil-works/pi-ai/api/bedrock-converse-stream.lazy';
import { bedrockProviderModule } from '@earendil-works/pi-ai/bedrock-provider';
setBedrockProviderModule(bedrockProviderModule);

// Same single-file-bundle problem for OAuth flows: lazyOAuth loads flow modules
// through a bundler-opaque variable-specifier dynamic import, so toAuth/refresh
// on any oauth credential (openai-codex, github-copilot) throws
// "Cannot find module './<flow>.js'" at runtime — surfaced as
// "OAuth auth derivation failed". Statically register all flows instead.
import { registerBunOAuthFlows } from '@earendil-works/pi-ai/bun-oauth';
registerBunOAuthFlows();

// Model resolution (extracted for testability + custom-endpoint isolation)
import { resolvePiModel, isDeniedMiniModelId, isModelUsableWithAuth } from './model-resolution.ts';
import { registerDiscoveredAnthropicModels } from './discovered-models.ts';
import {
  connectionPiProvider,
  hasCustomEndpoint,
  pickCustomEndpointUtilityModel,
  sessionModelProviderError,
  syncPiCredentialStore,
} from './credential-routing.ts';
import { pickProviderAppropriateMiniModel } from './pick-mini-model.ts';
import { queryMiniModel } from './mini-model-query.ts';
import {
  CRAFT_PI_EPHEMERAL_QUERY_DEADLINE_MS,
  createCraftSettingsManager,
} from './session-settings.ts';
import {
  EphemeralQueryCancelledError,
  EphemeralQueryCoordinator,
  isEphemeralQueryCancellation,
  type EphemeralQueryContext,
  type EphemeralQueryResource,
} from './ephemeral-query-lifecycle.ts';
import {
  buildCustomEndpointModelDef,
  normalizeCustomEndpointModelEntry,
  stripPiPrefix,
  type CustomEndpointApi,
  type CustomEndpointConfig,
  type CustomEndpointModelEntry,
  type CustomEndpointModelOverrides,
} from './custom-endpoint-models.ts';

// Direct source imports from shared (bundled by bun build)
import { handleLargeResponse, estimateTokens, tokenLimitFor, setLargeResultFilter } from '../../shared/src/utils/large-response.ts';
import { getSessionPlansPath, getSessionPath } from '../../shared/src/sessions/storage.ts';
import { buildCallLlmRequest } from '../../shared/src/agent/llm-tool.ts';
import type { LLMQueryRequest, LLMQueryResult } from '../../shared/src/agent/llm-tool.ts';
import { PI_TOOL_NAME_MAP, THINKING_TO_PI } from '../../shared/src/agent/backend/pi/constants.ts';
import { getDefaultSummarizationModel } from '../../shared/src/config/models.ts';
import { createWebFetchTool } from './tools/web-fetch.ts';
import { createLiveSearchProvider } from './tools/search/resolve-provider.ts';
import { createSearchTool } from './tools/search/create-search-tool.ts';
import { allowCraftMetadataProperties, stripCraftMetadata } from './craft-metadata-schema.ts';
import { installTextToolCallRecovery, selectPrefetchableToolCalls } from './text-tool-call-recovery.ts';
import { ToolPrefetcher, approveToolInput } from './tool-prefetch.ts';
import {
  createCraftResourceLoader,
  createSystemPromptOverride,
  type SystemPromptOverride,
} from './system-prompt-override.ts';
import { readContextUsage, deferContextUsage } from './context-usage.ts';
import { waitForCompaction, MANUAL_COMPACT_WAIT_MS, PROMPT_COMPACT_WAIT_MS } from './compaction-wait.ts';
import type { PiCompactResult, PiContextUsagePayload, PiLargeResultGateRequest, PiLargeResultGateResponse } from '../../shared/src/agent/backend/pi/protocol.ts';
import { createLargeResultGateClient } from './large-result-gate.ts';
import type { PiCredential } from './adapt-credential.ts';
import { resolveCraftAgentDir } from './agent-dir.ts';
import { regionalProviderBaseUrl, toPiProviderId } from '../../shared/src/config/pi-provider-ids.ts';
import { providerEndpointEnv } from './provider-endpoint-env.ts';
import { assertPrivatePiModel } from './private-model-pin.ts';

// ============================================================
// Types — JSONL Protocol
// ============================================================

/** Init message from main process — configures the Pi agent server */
interface InitMessage {
  type: 'init';
  privatePiModelPin?: string;
  apiKey: string;
  model: string;
  cwd: string;
  thinkingLevel: string;
  workspaceRootPath: string;
  sessionId: string;
  sessionPath: string;
  workingDirectory: string;
  plansFolderPath: string;
  miniModel?: string;
  agentDir?: string;
  providerType?: string;
  authType?: string;
  workspaceId?: string;
  baseUrl?: string;
  branchFromSdkSessionId?: string;
  branchFromSessionPath?: string;
  branchFromSdkTurnId?: string;
  resumeSessionId?: string;
  customEndpoint?: CustomEndpointConfig;
  customModels?: Array<string | { id: string; contextWindow?: number; supportsImages?: boolean; piRuntime?: { api: 'anthropic-messages'; maxTokens: number; supportsImages: boolean } }>;
  /** Compact once context reaches this many tokens (config.json `autoCompactWindow`). */
  autoCompactWindow?: number;
  /**
   * The connection's provider, also when there is no piAuth (`environment` auth): the only
   * provider the session may authenticate (credential-routing.ts).
   */
  piAuthProvider?: string;
  piAuth?: { provider: string; credential: PiCredential };
}

interface RuntimeConfigUpdateMessage {
  type: 'update_runtime_config';
  id: string;
  model: string;
  providerType?: string;
  authType?: string;
  baseUrl?: string;
  customEndpoint?: CustomEndpointConfig;
  customModels?: Array<string | { id: string; contextWindow?: number; supportsImages?: boolean; piRuntime?: { api: 'anthropic-messages'; maxTokens: number; supportsImages: boolean } }>;
}

/** Messages from main process (stdin) */
type InboundMessage =
  | InitMessage
  | { type: 'prompt'; id: string; message: string; systemPrompt: string; images?: Array<{ type: 'image'; data: string; mimeType: string }> }
  /** The whole proxy tool set: it replaces the previous one. */
  | { type: 'register_tools'; tools: ProxyToolDef[] }
  | { type: 'tool_execute_response'; requestId: string; result: { content: string; isError: boolean } }
  | { type: 'pre_tool_use_response'; requestId: string; action: 'allow' | 'block' | 'modify'; input?: Record<string, unknown>; reason?: string }
  | PiLargeResultGateResponse
  | { type: 'abort' }
  | { type: 'mini_completion'; id: string; prompt: string }
  | { type: 'llm_query'; id: string; request: LLMQueryRequest }
  | { type: 'cancel_ephemeral_query'; id: string }
  | { type: 'ensure_session_ready'; id: string }
  | { type: 'set_model'; model: string }
  | { type: 'set_thinking_level'; level: string }
  | { type: 'compact'; id: string; customInstructions?: string }
  | { type: 'set_auto_compaction'; id: string; enabled: boolean; deferSession?: boolean }
  | RuntimeConfigUpdateMessage
  | { type: 'steer'; message: string }
  | { type: 'token_update'; piAuth: { provider: string; credential: PiCredential } }
  | { type: 'shutdown_if_idle'; id: string }
  | { type: 'commit_idle_shutdown'; id: string }
  | { type: 'cancel_idle_shutdown'; id: string }
  | { type: 'shutdown' };

/** Proxy tool definition from main process */
interface ProxyToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Canonical tool metadata propagated on Pi tool start events */
interface ToolExecutionMetadata {
  intent?: string;
  displayName?: string;
  source: 'interceptor';
}

type EnrichedToolExecutionStartEvent = Extract<AgentSessionEvent, { type: 'tool_execution_start' }> & {
  toolMetadata?: ToolExecutionMetadata;
};

type OutboundAgentEvent = (AgentSessionEvent | EnrichedToolExecutionStartEvent | { type: 'context_usage' }) & PiContextUsagePayload;

/** Messages to main process (stdout) */
interface OutboundReady { type: 'ready'; sessionId: string | null; callbackPort: number; supportsIdleShutdown: true }
interface OutboundEvent { type: 'event'; event: OutboundAgentEvent }
interface OutboundPreToolUseReq {
  type: 'pre_tool_use_request';
  requestId: string;
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
}
interface OutboundToolExecReq { type: 'tool_execute_request'; requestId: string; toolName: string; toolCallId?: string; args: Record<string, unknown> }
interface OutboundSessionToolCompleted { type: 'session_tool_completed'; toolName: string; args: Record<string, unknown>; isError: boolean }
interface OutboundMiniResult { type: 'mini_completion_result'; id: string; text: string | null }
interface OutboundLlmQueryResult {
  type: 'llm_query_result';
  id: string;
  result: LLMQueryResult | null;
  errorMessage?: string;
  /**
   * When set, signals the main process that a generic `error` with the same code
   * was also emitted on the error channel (for centralized auth-refresh detection).
   */
  errorCode?: string;
}
interface OutboundEnsureSessionReadyResult { type: 'ensure_session_ready_result'; id: string; sessionId: string | null }
interface OutboundCompactResult {
  type: 'compact_result';
  id: string;
  success: boolean;
  result?: PiCompactResult;
  errorMessage?: string;
}
interface OutboundSetAutoCompactionResult {
  type: 'set_auto_compaction_result';
  id: string;
  success: boolean;
  enabled: boolean;
  errorMessage?: string;
}
interface OutboundRuntimeConfigUpdateResult {
  type: 'update_runtime_config_result';
  id: string;
  success: boolean;
  updated: boolean;
  errorMessage?: string;
}
interface OutboundSessionIdUpdate { type: 'session_id_update'; sessionId: string }
interface OutboundError { type: 'error'; message: string; code?: string; id?: string }

type OutboundMessage =
  | OutboundReady
  | { type: 'idle_shutdown_deferred' | 'idle_shutdown_ready'; id: string }
  | OutboundEvent
  | OutboundPreToolUseReq
  | OutboundToolExecReq
  | OutboundSessionToolCompleted
  | OutboundMiniResult
  | OutboundLlmQueryResult
  | OutboundEnsureSessionReadyResult
  | OutboundCompactResult
  | OutboundSetAutoCompactionResult
  | OutboundRuntimeConfigUpdateResult
  | OutboundSessionIdUpdate
  | PiLargeResultGateRequest
  | OutboundError;

// ============================================================
// State
// ============================================================

let piSession: AgentSession | null = null;
let sessionCreationPromise: Promise<AgentSession> | null = null;
let activeCommands = 0;
let activeCallbackRequests = 0;
let activeToolExecutions = 0;
let shutdownCommitted = false;
let preparedShutdownId: string | null = null;
let abortGeneration = 0;
const promptGeneration = new AsyncLocalStorage<number>();
const promptRuns = new Set<Promise<void>>();
let stopBarrier: Promise<void> | null = null;
// Once an identity is selected, recreation for changed tools must keep it.
let resumeSessionId: string | undefined;
let resumeSessionFile: string | undefined;
let requestedAutoCompaction: boolean | undefined;
class PiResumeError extends Error {}

function failResume(error: Error): void {
  shutdownCommitted = true;
  send({ type: 'error', message: error.message, code: 'pi_resume_error' });
  stopCallbackServer();
  process.stdin.pause();
  process.stdout.write('', () => process.exit(1));
}
// Forces Craft's system prompt onto piSession (see system-prompt-override.ts);
// recreated together with the session.
let piSessionPromptOverride: SystemPromptOverride | null = null;
// A stop must also cancel a manual compact still waiting for auto-compaction.
let compactionEpoch = 0;
let piModelRegistry: PiModelRegistry | null = null;
let moduleCredentialStore: InMemoryCredentialStore | null = null;
// Cached runtime build shared by the main session and ephemeral queryLlm
// sessions — see createAuthenticatedRuntime. Cached as a promise so concurrent
// first callers coalesce onto one build instead of racing.
let moduleRuntimePromise: Promise<{
  modelRuntime: PiModelRuntime;
  modelRegistry: PiModelRegistry;
}> | null = null;
let unsubscribeEvents: (() => void) | null = null;

const ephemeralQueries = new EphemeralQueryCoordinator();
let localEphemeralQueryCounter = 0;

function nextLocalEphemeralQueryId(source: string): string {
  localEphemeralQueryCounter += 1;
  return `${source}-${localEphemeralQueryCounter}`;
}

// Init config (set on 'init' message)
let initConfig: Extract<InboundMessage, { type: 'init' }> | null = null;

// Mutable state
let currentUserMessage = '';

// Pending promises for async handshakes
const pendingPreToolUse = new Map<string, { resolve: (response: { action: string; input?: Record<string, unknown>; reason?: string }) => void }>();
const pendingToolExecutions = new Map<string, { resolve: (result: { content: string; isError: boolean }) => void }>();

// Pending session MCP tool calls for completion detection
const pendingSessionToolCalls = new Map<string, { toolName: string; arguments: Record<string, unknown> }>();

// Proxy tool definitions from main process
let proxyToolDefs: ProxyToolDef[] = [];

// Speculative prefetch for read-only tools (enables parallel execution despite Pi SDK's sequential loop).
// When the LLM emits multiple call_llm tool calls in a single message, we start them all on
// message_end (before executeToolCalls iterates sequentially). Each call first passes the
// pre-tool-use approval (protected reads, mode, Ask prompt, modify, PreToolUse automation); only
// an approved call's tool_execute_request is sent, with the approved input (#121). The tool
// wrapper and the proxy tool's execute() then consume that approval and result instead of
// asking again. See tool-prefetch.ts.
const PREFETCHABLE_TOOLS = new Set(['call_llm']);
const prefetcher = new ToolPrefetcher({
  decide: (toolName, input, toolCallId) => requestPreToolUseDecision(toolName, input, toolCallId),
  execute: (toolName, toolCallId, args) => sendToolExecuteRequest(`prefetch-${toolCallId}`, toolName, toolCallId, args),
  prepareArgs: (call) => {
    // The arguments the SDK will hand to the tool: validated against the registered schema, so
    // the approved input is exactly what the wrapper sees. Invalid calls are not prefetched.
    const def = proxyToolDefs.find(d => d.name === call.name);
    if (!def) return null;
    const validated = validateToolArguments(
      { parameters: allowCraftMetadataProperties(def.inputSchema) } as never,
      call as never,
    );
    return validated && typeof validated === 'object' && !Array.isArray(validated)
      ? { ...(validated as Record<string, unknown>) }
      : null;
  },
  strip: (input) => stripCraftMetadata(input),
  log: (message) => debugLog(message),
});

function isPrefetchableTool(toolName: string): boolean {
  const stripped = toolName.replace(/^(mcp__session__|session__)/, '');
  return PREFETCHABLE_TOOLS.has(stripped);
}

// Flag: proxy tools changed since last session creation — session needs recreation
let toolsChanged = false;

// Callback server for call_llm
let callbackServer: http.Server | null = null;
let callbackPort = 0;

// ============================================================
// JSONL I/O
// ============================================================

function send(msg: OutboundMessage): void {
  const line = JSON.stringify(msg);
  process.stdout.write(line + '\n');
}

function debugLog(message: string): void {
  if (process.env.CRAFT_PRIVATE_PI === '1') return;
  // Write debug messages to stderr so they don't interfere with JSONL protocol
  process.stderr.write(`[pi-server] ${message}\n`);
}

// Large tool results (decision model, toggle `largeResults`): handleLargeResponse asks the
// main process for the parts the agent's intent needs before summarizing.
const largeResultGate = createLargeResultGateClient(send);
setLargeResultFilter(largeResultGate.filter);

/** Find the most recent .jsonl session file in a directory. */
function findMostRecentSessionFile(sessionDir: string): string | null {
  if (!existsSync(sessionDir)) return null;
  let best: { path: string; mtime: number } | null = null;
  for (const entry of readdirSync(sessionDir)) {
    if (!entry.endsWith('.jsonl')) continue;
    const fullPath = join(sessionDir, entry);
    const mtime = statSync(fullPath).mtimeMs;
    if (!best || mtime > best.mtime) {
      best = { path: fullPath, mtime };
    }
  }
  return best?.path ?? null;
}

// ============================================================
// Callback Server (for call_llm from session MCP server)
// ============================================================

async function startCallbackServer(): Promise<void> {
  if (callbackServer) return;

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/call-llm') {
      res.writeHead(404);
      res.end();
      return;
    }
    if (shutdownCommitted || preparedShutdownId !== null) {
      res.writeHead(503);
      res.end();
      return;
    }
    activeCallbackRequests++;
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;

      debugLog('Received call_llm request via callback server');
      const result = await preExecuteCallLlm(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      debugLog(`call_llm via callback failed: ${msg}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: msg }));
    } finally {
      activeCallbackRequests--;
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      callbackPort = typeof addr === 'object' && addr ? addr.port : 0;
      debugLog(`Callback server listening on 127.0.0.1:${callbackPort}`);
      resolve();
    });
    server.on('error', reject);
  });

  callbackServer = server;
}

function stopCallbackServer(): void {
  if (callbackServer) {
    callbackServer.close();
    callbackServer = null;
    callbackPort = 0;
  }
}

// ============================================================
// Pi Session Management
// ============================================================

function resolvedCwd(): string {
  const wd = initConfig?.cwd || initConfig?.workingDirectory || process.cwd();
  if (wd.startsWith('~/')) return join(homedir(), wd.slice(2));
  if (wd === '~') return homedir();
  return wd;
}

/**
 * Expose the active Pi model API/provider/base URL to the interceptor process.
 * This gives the interceptor a robust routing hint (instead of brittle URL-only matching).
 */
function setInterceptorApiHints(model: { api?: string; provider?: string; baseUrl?: string } | undefined): void {
  if (!model) {
    delete process.env.CRAFT_PI_MODEL_API;
    delete process.env.CRAFT_PI_MODEL_PROVIDER;
    delete process.env.CRAFT_PI_MODEL_BASE_URL;
    return;
  }

  process.env.CRAFT_PI_MODEL_API = model.api || '';
  process.env.CRAFT_PI_MODEL_PROVIDER = model.provider || '';
  process.env.CRAFT_PI_MODEL_BASE_URL = model.baseUrl || '';

  debugLog(
    `[interceptor-hint] api=${process.env.CRAFT_PI_MODEL_API || '-'} provider=${process.env.CRAFT_PI_MODEL_PROVIDER || '-'} baseUrl=${process.env.CRAFT_PI_MODEL_BASE_URL || '-'}`,
  );
}

/**
 * Resolve the API key for custom endpoint auth.
 * Returns empty string for local endpoints (Ollama etc.) that don't need auth.
 */
function resolveCustomEndpointApiKey(): string {
  if (initConfig?.piAuth?.credential?.type === 'api_key') {
    return initConfig.piAuth.credential.key;
  }
  const key = initConfig?.apiKey || '';
  if (!key && initConfig?.baseUrl) {
    if (isLocalhostUrl(initConfig.baseUrl)) {
      // Local endpoints (Ollama, LM Studio) don't need auth.
      // Pi SDK requires a truthy apiKey to register models, so use a placeholder.
      return 'not-needed';
    }
    debugLog('[custom-endpoint] Warning: no API key found for non-localhost endpoint — requests will likely fail');
  }
  return key;
}

function isLocalhostUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    const normalizedHostname = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
    return normalizedHostname === 'localhost' || normalizedHostname === '127.0.0.1' || normalizedHostname === '::1';
  } catch {
    return false;
  }
}

/** Model IDs currently registered under the custom-endpoint provider */
let customEndpointModelIds: Set<string> = new Set();

/**
 * A regional preset (OpenAI EU/US): the SDK provider whose built-in models all go to the
 * region's API, set at init (pi-provider-ids.ts `regionalProviderBaseUrl`).
 */
let pinnedProviderEndpoint: { provider: string; baseUrl: string } | null = null;
let unknownPriceModelIds = new Set<string>();

/**
 * Register (or re-register) the custom-endpoint provider with the given models.
 * Note: registerProvider replaces the entire provider, so we maintain a Set of all
 * known model IDs and always pass the full set.
 */
const customModelOverrides = new Map<string, CustomEndpointModelOverrides>();

function registerCustomEndpointModels(
  registry: PiModelRegistry,
  api: CustomEndpointApi,
  baseUrl: string,
  models: CustomEndpointModelEntry[],
): void {
  for (const m of models) {
    customEndpointModelIds.add(m.id);
    if (m.contextWindow || m.supportsImages !== undefined) {
      customModelOverrides.set(m.id, {
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.supportsImages !== undefined ? { supportsImages: m.supportsImages } : {}),
      });
    }
  }
  const allIds = [...customEndpointModelIds];
  registry.registerProvider('custom-endpoint', {
    baseUrl,
    apiKey: resolveCustomEndpointApiKey(),
    api,
    authHeader: true,
    models: allIds.map(id => buildCustomEndpointModelDef(
      id,
      {
        supportsImages: initConfig?.customEndpoint?.supportsImages === true,
        maxTokens: initConfig?.customEndpoint?.maxTokens,
      },
      customModelOverrides.get(id),
      api,
    )),
  });
  debugLog(`Registered custom endpoint: ${baseUrl} with ${allIds.length} model(s) [${allIds.join(', ')}], api: ${api}`);
}

/**
 * Register one more model for the custom endpoint and return it: a session model,
 * set_model or a runtime update can name a model the connection's list doesn't have,
 * and the endpoint is the only place a custom-endpoint session's model may run.
 */
function registerCustomEndpointModel(registry: PiModelRegistry, modelId: string): ReturnType<PiModelRegistry['find']> {
  const api = initConfig?.customEndpoint?.api;
  const baseUrl = initConfig?.baseUrl?.trim();
  if (!api || !baseUrl) return undefined;
  const bareId = stripPiPrefix(modelId);
  registerCustomEndpointModels(registry, api, baseUrl, [{ id: bareId }]);
  return registry.find('custom-endpoint', bareId) ?? undefined;
}

/**
 * Get the shared credential store + model runtime + registry, (re-)injecting
 * the user's credentials on every call. Used by both the main session and
 * ephemeral queryLlm sessions.
 *
 * The runtime + registry are cached at module scope: ModelRuntime.create
 * composes the full builtin provider catalog and runs an availability refresh,
 * which is pure waste to repeat per queryLlm call. Sharing is safe because
 * the SDK's RuntimeCredentials wrapper reads through to the store without
 * caching — the credential writes below (and token_update's) are immediately
 * visible through the cached runtime. Sharing one registry also means
 * set_model / update_runtime_config mutate the registry every consumer
 * resolves from, instead of only the main session's copy.
 */
async function createAuthenticatedRuntime(): Promise<{
  modelRuntime: PiModelRuntime;
  modelRegistry: PiModelRegistry;
}> {
  // Reuse the module-level credential store if already created (allows token_update
  // to mutate it). Only create a new one on first call or after re-init.
  if (!moduleCredentialStore) {
    moduleCredentialStore = new InMemoryCredentialStore();
  }
  const credentials = moduleCredentialStore;
  // The connection's credential plus blocking entries for every other provider (for a
  // custom endpoint, whose key goes to the endpoint alone, for all of them), before the
  // runtime takes its first look at which providers authenticate (credential-routing.ts).
  await syncPiCredentialStore(credentials, initConfig, debugLog);

  if (!moduleRuntimePromise) {
    const build = async (): Promise<{
      modelRuntime: PiModelRuntime;
      modelRegistry: PiModelRegistry;
    }> => {
      // In-memory runtime: no auth.json/models.json file IO, no create-time network refresh.
      const modelRuntime = await PiModelRuntime.create({
        credentials,
        modelsPath: null,
        modelsStore: new InMemoryModelsStore(),
      });
      if (initConfig?.privatePiModelPin) {
        const pin = initConfig.privatePiModelPin;
        const stream = modelRuntime.streamSimple.bind(modelRuntime);
        modelRuntime.streamSimple = ((model, context, options) => {
          assertPrivatePiModel(model, pin);
          return stream(model, context, options);
        }) as typeof modelRuntime.streamSimple;
      }
      const modelRegistry = new PiModelRegistry(modelRuntime);

      unknownPriceModelIds = new Set();
      if (initConfig?.piAuthProvider === 'anthropic' && initConfig.authType === 'api_key' && !initConfig.baseUrl && !initConfig.customEndpoint) {
        unknownPriceModelIds = registerDiscoveredAnthropicModels(modelRegistry, initConfig.customModels ?? []);
      }

      // A regional preset: the provider's built-in models, all at the region's API (a
      // registration without models only replaces their base URL).
      if (pinnedProviderEndpoint) {
        modelRegistry.registerProvider(pinnedProviderEndpoint.provider, { baseUrl: pinnedProviderEndpoint.baseUrl });
        debugLog(`Regional API: ${pinnedProviderEndpoint.provider} models go to ${pinnedProviderEndpoint.baseUrl}`);
      }

      // Register custom endpoint models dynamically via Pi SDK's registerProvider API.
      // This makes arbitrary OpenAI/Anthropic-compatible endpoints work through the Pi SDK
      // by creating synthetic Model<Api> objects that the SDK requires. One-time per cache
      // lifetime: later config changes re-register via update_runtime_config, which
      // operates on this same shared registry.
      const baseUrl = initConfig?.baseUrl?.trim();
      if (baseUrl && initConfig?.customEndpoint) {
        const { api } = initConfig.customEndpoint;
        const modelEntries: CustomEndpointModelEntry[] = (initConfig.customModels?.length
          ? initConfig.customModels
          : [initConfig.model || 'default']
        ).map(normalizeCustomEndpointModelEntry);
        customEndpointModelIds = new Set();  // Reset on fresh registry creation
        registerCustomEndpointModels(modelRegistry, api, baseUrl, modelEntries);
      } else if (baseUrl && !pinnedProviderEndpoint) {
        debugLog('Custom endpoint without protocol config — models may not resolve. Set customEndpoint.api for proper routing.');
      }

      // Publish at creation (not in ensureSession) so update_runtime_config can
      // re-register custom endpoint models even before any session exists.
      piModelRegistry = modelRegistry;
      return { modelRuntime, modelRegistry };
    };
    moduleRuntimePromise = build().catch((error) => {
      // Don't cache a failed build — let the next caller retry.
      moduleRuntimePromise = null;
      throw error;
    });
  }
  return moduleRuntimePromise;
}

function ensureSession(): Promise<AgentSession> {
  if (piSession) return Promise.resolve(piSession);
  if (!sessionCreationPromise) {
    const creation = createSession();
    sessionCreationPromise = creation;
    void creation.finally(() => {
      if (sessionCreationPromise === creation) sessionCreationPromise = null;
    }).catch(() => {});
  }
  return sessionCreationPromise;
}

async function createSession(): Promise<AgentSession> {
  if (piSession) return piSession;
  if (!initConfig) throw new Error('Cannot create session: init not received');

  const cwd = resolvedCwd();

  const { modelRuntime, modelRegistry } = await createAuthenticatedRuntime();

  // Build tools: coding tools + web tools wrapped with permission hooks + proxy tools.
  // Search provider is selected based on the user's LLM connection (resolve-provider.ts):
  //   - OpenAI/OpenRouter → Responses API built-in web_search
  //   - ChatGPT Plus (openai-codex) → ChatGPT backend responses endpoint
  //   - Google → Gemini API with googleSearch grounding
  //   - Others, and custom endpoints (a base URL that isn't the provider's official
  //     API) → DuckDuckGo fallback, so their key never reaches the provider
  //
  // IMPORTANT: resolved on each search call from the live initConfig, so token_update
  // (piAuth), set_model (the model the ChatGPT backend searches with, instead of a
  // hardcoded one, craft-agents-oss#1023) and update_runtime_config (baseUrl; it
  // replaces initConfig) take effect without recreating the session.
  const searchTool = createSearchTool(createLiveSearchProvider(() => initConfig));
  const webFetchTool = createWebFetchTool(() =>
    initConfig ? getSessionPath(initConfig.workspaceRootPath, initConfig.sessionId) : null
  );
  const webTools = [searchTool, webFetchTool];

  // Pi SDK tool registration contract (1.x):
  //   - `customTools` accepts ToolDefinition[] — our hook-wrapped objects go here.
  //     A custom tool replaces the built-in of the same name in _refreshToolRegistry,
  //     so our hooked versions take effect (permissions + large-response summarization).
  //   - `tools` is an allowlist of tool names (`*` patterns and `+name`/`-name`
  //     modifiers also exist — keep plain names) and MUST name every tool we want
  //     active: unlisted built-in, custom and extension tools are filtered out, and a
  //     named tool is activated even when it is not a default. Our source proxies are
  //     `mcp__<slug>__<tool>`, so the allowlist also filters Pi-side MCP tools.
  //   - Do NOT pass tool *objects* to `tools` — names are matched as strings, so
  //     objects match nothing → zero tools active.
  const builtinDefs = [
    createReadToolDefinition(cwd),
    createBashToolDefinition(cwd),
    createEditToolDefinition(cwd),
    createWriteToolDefinition(cwd),
    createGrepToolDefinition(cwd),
    createFindToolDefinition(cwd),
    createLsToolDefinition(cwd),
  ];
  const proxyTools = buildProxyTools();
  const wrappedAll = wrapToolsWithHooks([...builtinDefs, ...webTools, ...proxyTools]);
  const toolAllowlist = wrappedAll.map(t => t.name);
  debugLog(`Session tools: ${builtinDefs.length} builtin + ${webTools.length} web + ${proxyTools.length} proxy = ${wrappedAll.length} total`);

  // Build session options.
  // settingsManager: explicit in-memory settings (retry policy, compaction)
  // instead of the SDK default that merges `<cwd>/.pi/settings.json` from the
  // user's working directory and writes to `<agentDir>/settings.json`.
  const settingsManager = createCraftSettingsManager('main', { autoCompactWindow: initConfig.autoCompactWindow, privatePolicy: !!initConfig.privatePiModelPin });
  if (initConfig.privatePiModelPin) {
    settingsManager.setCacheWarmingMode('off');
    settingsManager.setCompactionEnabled(false);
    settingsManager.setRetryEnabled(false);
  }
  // Resource isolation: never resolve extensions/skills from ~/.pi/agent.
  const agentDir = resolveCraftAgentDir(initConfig);
  const sessionOptions: CreateAgentSessionOptions = {
    cwd,
    agentDir,
    modelRuntime,
    customTools: wrappedAll,
    tools: toolAllowlist,
    settingsManager,
  };

  if (initConfig.sessionPath) {
    // Session resume: use a per-Craft-session directory so the Pi SDK can
    // persist and resume its own session across subprocess restarts.
    // continueRecent() loads the existing session if one exists, otherwise
    // creates a new one — so this handles both first-run and resume.
    const sessionDir = join(initConfig.sessionPath, '.pi-sessions');
    mkdirSync(sessionDir, { recursive: true });

    // A branch forks from its parent once. Later (the session rebuilt for new tools, the app
    // restarted) it continues its own file: forking again replaced its history with the parent's.
    if (resumeSessionId !== undefined) {
      if (!resumeSessionFile || !existsSync(resumeSessionFile)) {
        throw new PiResumeError('Pi session resume failed: the selected journal is unavailable');
      }
      let manager: PiSessionManager;
      try {
        manager = PiSessionManager.open(resumeSessionFile, sessionDir, cwd);
      } catch {
        throw new PiResumeError('Pi session resume failed: the selected journal could not be opened');
      }
      if (manager.getSessionId() !== resumeSessionId) {
        throw new PiResumeError('Pi session resume failed: the selected journal identity changed');
      }
      sessionOptions.sessionManager = manager;
    } else if (initConfig.branchFromSessionPath && !findMostRecentSessionFile(sessionDir)) {
      // Branching: fork from the parent session's Pi session file.
      // Branches must not silently degrade to fresh sessions.
      const parentPiSessionDir = join(initConfig.branchFromSessionPath, '.pi-sessions');
      const parentPiSessionFile = findMostRecentSessionFile(parentPiSessionDir);
      if (!parentPiSessionFile) {
        throw new Error(`Pi branch preflight failed: no parent Pi session file found in ${parentPiSessionDir}`);
      }

      debugLog(`Forking Pi session from parent: ${parentPiSessionFile}`);
      let forkedSessionManager: PiSessionManager;
      if (initConfig.branchFromSdkTurnId) {
        // Keep the SDK's uncut fork out of continueRecent's search until the
        // anchor is checked and the cutoff has been persisted. This also makes
        // retries after a failed preflight safe, including after a restart.
        const stagingDir = mkdtempSync(join(sessionDir, '.branch-staging-'));
        try {
          const staged = PiSessionManager.forkFrom(parentPiSessionFile, cwd, stagingDir);
          const anchorId = initConfig.branchFromSdkTurnId;
          const anchorEntry = staged.getEntry(anchorId);
          if (!anchorEntry) {
            throw new Error(`Pi branch preflight failed: branch anchor not found: ${anchorId}`);
          }
          staged.branch(anchorId);
          // branch() moves the leaf in memory only: the file reopened before the branch's first
          // message would take its last entry, the parent's latest, as the leaf. An entry under the
          // anchor (not part of the model's context) keeps the cutoff in the file.
          staged.appendCustomEntry('craft-branch-point', { anchorId });
          const stagedFile = staged.getSessionFile();
          if (!stagedFile) throw new Error('Pi branch preflight failed: fork has no session file');
          const finalFile = join(sessionDir, basename(stagedFile));
          renameSync(stagedFile, finalFile);
          forkedSessionManager = PiSessionManager.open(finalFile, sessionDir, cwd);
          debugLog(`Applied Pi branch cutoff at entry: ${anchorId}`);
        } finally {
          rmSync(stagingDir, { recursive: true, force: true });
        }
      } else {
        forkedSessionManager = PiSessionManager.forkFrom(parentPiSessionFile, cwd, sessionDir);
      }

      sessionOptions.sessionManager = forkedSessionManager;
    } else {
      sessionOptions.sessionManager = PiSessionManager.continueRecent(cwd, sessionDir);
    }

  }

  // Set model if specified. With a custom endpoint the session always runs on an
  // endpoint model: one the connection's list doesn't have is registered for the
  // endpoint (as set_model does), and a session without a model takes the first
  // registered one. The Pi SDK's own default would be a built-in model of the vendor
  // the endpoint's credential is labelled with. Any other session whose model doesn't
  // resolve gets the SDK's default model of the connection's provider: the only provider
  // that authenticates (credential-routing.ts), checked once the session exists.
  const customEndpointOnly = hasCustomEndpoint(initConfig);
  const authProvider = connectionPiProvider(initConfig);
  const sessionModelId = initConfig.model || (customEndpointOnly ? [...customEndpointModelIds][0] : undefined);
  if (sessionModelId) {
    try {
      const piModel = resolvePiModel(modelRegistry, sessionModelId, authProvider, customEndpointOnly)
        ?? (customEndpointOnly ? registerCustomEndpointModel(modelRegistry, sessionModelId) : undefined);
      if (piModel) {
        // Verify resolved model's provider is compatible with the authenticated provider.
        // Without this, a model that resolves to a different provider (e.g. azure
        // when authed as github-copilot) would cause "No API key found" at runtime.
        if (isModelUsableWithAuth(piModel.provider, authProvider, customEndpointOnly)) {
          sessionOptions.model = piModel;
          setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
        } else {
          debugLog(`Model ${sessionModelId} resolved to incompatible provider ${piModel.provider} (expected ${authProvider}), skipping`);
          setInterceptorApiHints(undefined);
        }
      } else {
        debugLog(`Model ${sessionModelId} did not resolve; the Pi SDK picks its default model of ${authProvider ?? 'any provider that authenticates'}`);
        setInterceptorApiHints(undefined);
      }
    } catch {
      debugLog(`Could not resolve Pi model: ${sessionModelId}`);
      setInterceptorApiHints(undefined);
    }
  } else {
    setInterceptorApiHints(undefined);
  }
  if (customEndpointOnly && !sessionOptions.model) {
    throw new Error(`No model for the custom endpoint (session model: ${initConfig.model || 'none'}); not starting the session on the Pi SDK's default model`);
  }
  if (initConfig.privatePiModelPin) {
    if (initConfig.providerType !== 'pi' || initConfig.authType !== 'api_key' ||
        initConfig.piAuthProvider !== 'openai' || initConfig.baseUrl || initConfig.customEndpoint ||
        initConfig.piAuth?.provider !== 'openai' || initConfig.piAuth.credential.type !== 'api_key' || !sessionOptions.model) {
      throw new Error('Private Pi runtime is unavailable');
    }
    assertPrivatePiModel(sessionOptions.model, initConfig.privatePiModelPin);
  }

  // Set thinking level
  const piThinkingLevel = THINKING_TO_PI[initConfig.thinkingLevel as keyof typeof THINKING_TO_PI];
  if (piThinkingLevel) {
    sessionOptions.thinkingLevel = piThinkingLevel;
  }

  // Craft's system prompt is forced through a before_agent_start extension
  // registered on the resource loader (see system-prompt-override.ts). The
  // loader otherwise mirrors the one createAgentSession would build itself.
  const systemPromptOverride = createSystemPromptOverride();
  sessionOptions.resourceLoader = await createCraftResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    systemPromptOverride,
  });

  // Create the session — tools flow through customTools + allowlist (see comment above).
  const { session } = await createAgentSession(sessionOptions);
  // Settings can change while the resource loader or SDK is creating the session.
  // Apply the latest model before publishing the session, repeating if another
  // update arrives while setModel is suspended.
  let appliedModelId = sessionModelId;
  while (initConfig.model !== appliedModelId) {
    const requestedModel = initConfig.model;
    const model = resolvePiModel(modelRegistry, requestedModel, authProvider, customEndpointOnly)
      ?? (customEndpointOnly ? registerCustomEndpointModel(modelRegistry, requestedModel) : undefined);
    if (model && isModelUsableWithAuth(model.provider, authProvider, customEndpointOnly)) {
      await session.setModel(model);
      setInterceptorApiHints(model as { api?: string; provider?: string; baseUrl?: string });
    } else {
      debugLog(`[set_model] Could not resolve model: ${requestedModel}`);
    }
    appliedModelId = requestedModel;
  }
  const latestThinking = Object.hasOwn(THINKING_TO_PI, initConfig.thinkingLevel)
    ? THINKING_TO_PI[initConfig.thinkingLevel as keyof typeof THINKING_TO_PI] : undefined;
  if (latestThinking) session.setThinkingLevel(latestThinking);
  // A toggle may arrive while session creation is awaiting the SDK.
  if (requestedAutoCompaction !== undefined) session.setAutoCompactionEnabled(requestedAutoCompaction);
  // The model the SDK picked when none was set (or restored from the session file) must
  // belong to the connection too; the blocked store already keeps other providers out.
  const modelError = sessionModelProviderError(session.model?.provider, initConfig);
  if (modelError) {
    session.dispose();
    throw new Error(`${modelError}; not starting the session (session model: ${initConfig.model || 'none'})`);
  }
  if (!sessionOptions.model && session.model) {
    debugLog(`Session runs on the Pi SDK's default model: ${session.model.provider}/${session.model.id}`);
  }
  // #56: recover tool calls the model emitted as literal DSML text (patched pi-agent-core hook).
  installTextToolCallRecovery(session.agent, debugLog);
  // Pi can finish asynchronous prompt preparation after abort(), before the
  // core has an AbortController. Fence its first dispatch using the generation
  // of the initiating prompt; compaction and utility sessions have no store.
  const corePrompt = session.agent.prompt.bind(session.agent);
  session.agent.prompt = (async (...args: Parameters<typeof session.agent.prompt>) => {
    const generation = promptGeneration.getStore();
    if (generation !== undefined && generation !== abortGeneration) {
      throw new Error('Pi prompt aborted before dispatch');
    }
    return corePrompt(...args);
  }) as typeof session.agent.prompt;
  piSession = session;
  piSessionPromptOverride = systemPromptOverride;

  toolsChanged = false;
  debugLog(`Created Pi session: ${session.sessionId} (${wrappedAll.length} tools)`);

  // Notify main process of session ID
  send({ type: 'session_id_update', sessionId: session.sessionId });

  return session;
}


// ============================================================
// Tool Wrapping (Permission Enforcement + Large Response Summarization)
// ============================================================

/**
 * Shared permission enforcement for both coding tools and proxy tools.
 * Checks mode-manager rules and, in Ask mode, prompts the user via the
 * pending-permissions handshake. Throws on deny or block.
 */
/**
 * Send pre_tool_use_request to main process and wait for response.
 * Returns the (potentially modified) input if approved, throws if blocked.
 * All permission checking, transforms, and source activation happen in the main process.
 */
async function requestPreToolUseDecision(
  sdkToolName: string,
  input: Record<string, unknown>,
  toolCallId?: string,
): Promise<{ action: string; input?: Record<string, unknown>; reason?: string }> {
  const requestId = `pi-ptu-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  send({
    type: 'pre_tool_use_request',
    requestId,
    toolName: sdkToolName,
    ...(toolCallId ? { toolCallId } : {}),
    input,
  });

  return new Promise<{ action: string; input?: Record<string, unknown>; reason?: string }>((resolve) => {
    pendingPreToolUse.set(requestId, { resolve });
  });
}

async function requestPreToolUseApproval(
  sdkToolName: string,
  input: Record<string, unknown>,
  toolCallId?: string,
): Promise<Record<string, unknown>> {
  const response = await requestPreToolUseDecision(sdkToolName, input, toolCallId);

  if (response.action === 'block') {
    throw new Error(response.reason || `Tool "${sdkToolName}" is not allowed`);
  }

  return response.action === 'modify' && response.input ? response.input : input;
}

/** Ask the main process to execute a proxy tool; the caller must already hold an approval for it. */
function sendToolExecuteRequest(
  requestId: string,
  toolName: string,
  toolCallId: string,
  args: Record<string, unknown>,
): Promise<{ content: string; isError: boolean }> {
  const result = new Promise<{ content: string; isError: boolean }>((resolve) => {
    pendingToolExecutions.set(requestId, { resolve });
  });
  send({ type: 'tool_execute_request', requestId, toolName, toolCallId, args });
  return result;
}

function wrapToolsWithHooks(tools: ToolDefinition<any, any>[]): ToolDefinition<any, any>[] {
  return tools.map(tool => wrapSingleTool(tool));
}

function wrapSingleTool(tool: ToolDefinition<any, any>): ToolDefinition<any, any> {
  const originalExecute = tool.execute;
  const parameters = allowCraftMetadataProperties(tool.parameters);

  const wrappedExecute: ToolDefinition<any, any>['execute'] = async (
    toolCallId,
    params,
    signal,
    onUpdate,
    ctx,
  ) => {
    if (shutdownCommitted || preparedShutdownId !== null) {
      throw new Error('Pi server is preparing to shut down');
    }
    activeToolExecutions++;
    try {
      const sdkToolName = PI_TOOL_NAME_MAP[tool.name] || tool.name;
      let inputObj: Record<string, unknown> = { ...(params as Record<string, unknown>) };

      // Extract intent before main process strips metadata (used for summarization)
      const intent = typeof inputObj._intent === 'string' ? inputObj._intent : undefined;

      // Normalize Pi SDK parameter names: path → file_path
      if ((sdkToolName === 'Write' || sdkToolName === 'Edit' || sdkToolName === 'MultiEdit' || sdkToolName === 'NotebookEdit')
          && typeof inputObj.path === 'string' && !inputObj.file_path) {
        inputObj = { ...inputObj, file_path: inputObj.path };
      }

      // A prefetched call (parallel call_llm) already has an approval in flight: wait on that one
      // instead of asking again. Otherwise ask the main process for permission checking + transforms.
      inputObj = await approveToolInput(prefetcher, toolCallId, inputObj, () =>
        requestPreToolUseApproval(sdkToolName, inputObj, toolCallId));

      // Metadata is for Craft UI only. Keep a final defensive strip here so the
      // upstream Pi tool implementation always receives clean executable args,
      // even if a future pre-tool-use path returns `allow` without modification.
      inputObj = stripCraftMetadata(inputObj);

      // Execute original tool with (potentially modified) input
      const result = await originalExecute(toolCallId, inputObj, signal, onUpdate, ctx);

      // --- Post-execute: large response summarization ---

      const resultText = result.content
        .filter((c): c is PiTextContent => c.type === 'text')
        .map(c => c.text)
        .join('');

      // Source the active model's contextWindow each call so the threshold
      // tracks set_model mid-session, not the model that was active at session
      // creation. Falls back to the fixed default when the model isn't set yet.
      const modelContextWindow = piSession?.agent.state.model?.contextWindow;
      if (estimateTokens(resultText) > tokenLimitFor(modelContextWindow) && initConfig) {
        try {
          const sessionPath = getSessionPath(
            initConfig.workspaceRootPath,
            initConfig.sessionId,
          );

          const largeResult = await handleLargeResponse({
            text: resultText,
            sessionPath,
            context: {
              toolName: sdkToolName,
              input: inputObj,
              intent,
              userRequest: currentUserMessage,
            },
            summarize: runMiniCompletion,
            contextWindow: modelContextWindow,
          });

          if (largeResult) {
            return {
              content: [{ type: 'text', text: largeResult.message }],
              details: result.details,
              ...(result.isError ? { isError: true } : {}),
            };
          }
        } catch (error) {
          debugLog(
            `Large response handling failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      return result;
    } finally {
      activeToolExecutions--;
    }
  };

  return {
    ...tool,
    parameters,
    execute: wrappedExecute,
  };
}

// ============================================================
// Proxy Tools (tools executed in main process)
// ============================================================

/**
 * A main-process tool result as a Pi tool result. Failures are flagged with
 * `isError` (Pi >=0.99) so the model gets an error tool result and
 * `tool_execution_end.isError` marks the call failed in Craft, as a thrown error
 * would; before, they reached both as successes.
 */
function proxyToolResult(result: { content: string; isError: boolean }): AgentToolResult<undefined> {
  return {
    content: [{ type: 'text', text: result.content }],
    details: undefined,
    ...(result.isError ? { isError: true } : {}),
  };
}

function buildProxyTools(): ToolDefinition<any, any>[] {
  debugLog(`Building proxy tools from ${proxyToolDefs.length} definitions: ${proxyToolDefs.map(t => t.name).join(', ')}`);

  return proxyToolDefs.map<ToolDefinition<any, any>>(def => ({
    name: def.name,
    label: def.name
      .replace(/^mcp__.*?__/, '')
      .replace(/_/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2'),
    description: def.description,
    // Pi SDK omits tools without promptSnippet from the system prompt's
    // "Available tools" section, making them invisible to the LLM.
    // Derive a snippet from the description so proxy tools are listed.
    promptSnippet: def.description.length > 200
      ? def.description.slice(0, 197) + '...'
      : def.description,
    parameters: def.inputSchema,
    execute: async (
      toolCallId: string,
      params: any,
    ): Promise<AgentToolResult<any>> => {
      // A call prefetched on message_end was approved by the tool wrapper (which awaited the
      // prefetch's approval) and its request is already in flight (or finished): take its result.
      const prefetched = prefetcher.consumeResult(toolCallId);
      if (prefetched) {
        debugLog(`Prefetch cache hit for ${def.name} (toolCallId: ${toolCallId})`);
        return proxyToolResult(await prefetched);
      }

      const inputObj = params as Record<string, unknown>;

      // Permission checking via main process
      const approvedInput = await requestPreToolUseApproval(def.name, inputObj, toolCallId);

      // Execute via main process
      const result = await sendToolExecuteRequest(
        `proxy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        def.name,
        toolCallId,
        approvedInput,
      );

      return proxyToolResult(result);
    },
  }));
}

// ============================================================
// LLM Query (ephemeral session for call_llm + mini completions)
// ============================================================

async function queryLlm(
  request: LLMQueryRequest,
  lifecycle: EphemeralQueryContext,
): Promise<LLMQueryResult> {
  lifecycle.throwIfCancelled();
  if (!initConfig) throw new Error('Cannot run queryLlm: init not received');
  if (initConfig.privatePiModelPin) throw new Error('Private Pi utility queries are unavailable');

  debugLog('[queryLlm] Starting');

  // Create authenticated runtime upfront — used by both the provider guard and the ephemeral
  // session; it also registers the custom endpoint's models.
  const { modelRuntime, modelRegistry } = await createAuthenticatedRuntime();
  lifecycle.throwIfCancelled();

  const authProvider = connectionPiProvider(initConfig);
  const customEndpointOnly = hasCustomEndpoint(initConfig);
  let model: string;

  if (customEndpointOnly) {
    // A custom endpoint's key goes to the endpoint alone: a model the endpoint hasn't
    // registered falls back to one it has, never to a vendor's mini model or Haiku.
    const requested = request.model ?? initConfig.miniModel;
    const endpointModel = pickCustomEndpointUtilityModel(requested, initConfig, customEndpointModelIds);
    if (!endpointModel) throw new Error('No model is registered for the custom endpoint');
    if (requested && endpointModel !== requested) {
      debugLog(`[queryLlm] Model ${requested} is not registered for the custom endpoint, using ${endpointModel}`);
    }
    model = endpointModel;
  } else {
    // Pick mini model. If the configured miniModel uses a different provider than
    // what the user authenticated with (e.g. gemini-2.5-pro when only anthropic
    // credentials exist), fall back to the default summarization model which uses
    // the same provider family.
    model = request.model ?? initConfig.miniModel ?? getDefaultSummarizationModel();

    // Keep the mini model on the connection's provider: it is the only one that
    // authenticates (credential-routing.ts).
    if (authProvider) {
      const bareModel = model.startsWith('pi/') ? model.slice(3) : model;
      const resolved = resolvePiModel(modelRegistry, bareModel, authProvider, false);
      if (!isModelUsableWithAuth(resolved?.provider, authProvider, false) || isDeniedMiniModelId(model, authProvider)) {
        // Anthropic: keep Haiku (the cheap/fast mini). For every other provider
        // Haiku is unresolvable, so walk PI_PREFERRED_DEFAULTS for a model that
        // actually works under the user's auth.
        const providerDefault = authProvider === 'anthropic'
          ? undefined
          : pickProviderAppropriateMiniModel(authProvider, modelRegistry, false);
        const fallback = providerDefault ?? getDefaultSummarizationModel();
        debugLog(`[queryLlm] Model ${bareModel} incompatible with ${authProvider} (resolved: ${resolved?.provider}), falling back to ${fallback}`);
        model = fallback;
      }
    }
  }

  const runQueryWithModel = async (modelId: string): Promise<string> => {
    lifecycle.throwIfCancelled();
    debugLog(`[queryLlm] Using model: ${modelId}`);

    // Resolve model — fail fast if unresolvable so we don't let the Pi SDK
    // fall back to its own internal default (which may require a provider
    // the user hasn't authenticated with, surfacing as a misleading
    // "No API key found for <provider>" error).
    const piModel = resolvePiModel(modelRegistry, modelId, authProvider, customEndpointOnly);
    if (!piModel) {
      throw new Error(
        `Could not resolve mini model "${modelId}" for provider "${authProvider ?? (customEndpointOnly ? 'custom-endpoint' : '(unknown)')}"`,
      );
    }

    // Create minimal ephemeral session: no tools (an empty allowlist also keeps
    // extension and MCP tools out), and the same isolated agentDir as the main
    // session plus the system-prompt override.
    const ephemeralSettings = createCraftSettingsManager('ephemeral');
    const ephemeralPromptOverride = createSystemPromptOverride();
    const ephemeralAgentDir = resolveCraftAgentDir(initConfig!);
    const ephemeralOptions: CreateAgentSessionOptions = {
      cwd: resolvedCwd(),
      agentDir: ephemeralAgentDir,
      modelRuntime,
      tools: [],
      sessionManager: PiSessionManager.inMemory(),
      settingsManager: ephemeralSettings,
      model: piModel,
      resourceLoader: await createCraftResourceLoader({
        cwd: resolvedCwd(),
        agentDir: ephemeralAgentDir,
        settingsManager: ephemeralSettings,
        systemPromptOverride: ephemeralPromptOverride,
      }),
    };

    const { session: ephemeralSession } = await createAgentSession(ephemeralOptions);
    const resource: EphemeralQueryResource = {
      abort: () => ephemeralSession.abort(),
      dispose: () => ephemeralSession.dispose(),
    };
    lifecycle.setResource(resource);

    let unsub: (() => void) | undefined;
    try {
      // Pi SDK ignores options.model for ephemeral sessions (same issue as options.tools).
      // Explicitly set the model after creation to ensure the mini model is used.
      try {
        await ephemeralSession.setModel(piModel);
      } catch {
        debugLog(`[queryLlm] Failed to set model on ephemeral session, proceeding with default`);
      }
      lifecycle.throwIfCancelled();

      debugLog(`[queryLlm] Created ephemeral session: ${ephemeralSession.sessionId}`);

      // Force the system prompt via the before_agent_start override registered
      // on this session's resource loader (see system-prompt-override.ts).
      const promptForSession =
        request.systemPrompt ?? 'Reply with ONLY the requested text. No explanation.';
      ephemeralPromptOverride.set(promptForSession);

      // Collect response text and errors from events. `prompt()` resolves only
      // after SDK retries/continuations settle, so the request-level coordinator
      // owns the one actual deadline around this call.
      let result = '';
      let lastError = '';

      unsub = ephemeralSession.subscribe((event: AgentSessionEvent) => {
        if (event.type !== 'message_end') return;

        // Only capture assistant messages — Pi SDK emits message_end for user messages too.
        const msg = event.message as {
          role?: string;
          content?: string | Array<{ type: string; text?: string }>;
          stopReason?: string;
          errorMessage?: string;
        };
        if (msg.role !== 'assistant') return;

        // Capture API errors from message_end (e.g. auth failures, model errors).
        if (msg.stopReason === 'error' && msg.errorMessage) {
          lastError = msg.errorMessage;
          debugLog(`[queryLlm] API error in message_end: ${msg.errorMessage}`);
        }

        if (typeof msg.content === 'string') {
          result = msg.content;
        } else if (Array.isArray(msg.content)) {
          result = msg.content
            .filter((c) => c.type === 'text' && c.text)
            .map((c) => c.text!)
            .join('');
        }
      });

      lifecycle.throwIfCancelled();
      await ephemeralSession.prompt(request.prompt);
      lifecycle.throwIfCancelled();
      debugLog(`[queryLlm] Result length: ${result.trim().length}`);

      // If we got no text but captured an error, throw so callers see the real issue.
      if (!result.trim() && lastError) {
        throw new Error(lastError);
      }

      return result.trim();
    } finally {
      unsub?.();
      lifecycle.clearResource(resource);
      ephemeralSession.dispose();
    }
  };

  return queryMiniModel({
    model,
    miniModel: initConfig.miniModel,
    sessionModel: initConfig.model,
    authProvider,
    modelRegistry,
    customEndpointOnly,
    onFallback: (rejectedModel, retryModel) => {
      debugLog(`[queryLlm] Model ${rejectedModel} unavailable, retrying with ${retryModel}`);
    },
  }, runQueryWithModel);
}

function runEphemeralLlmQuery(
  id: string,
  request: LLMQueryRequest,
): Promise<LLMQueryResult> {
  if (shutdownCommitted || preparedShutdownId !== null) {
    return Promise.reject(new Error('Pi server is preparing to shut down'));
  }
  return ephemeralQueries.run(
    id,
    CRAFT_PI_EPHEMERAL_QUERY_DEADLINE_MS,
    lifecycle => queryLlm(request, lifecycle),
  );
}

async function preExecuteCallLlm(input: Record<string, unknown>): Promise<LLMQueryResult> {
  const sessionPath = initConfig
    ? getSessionPath(initConfig.workspaceRootPath, initConfig.sessionId)
    : undefined;
  const request = await buildCallLlmRequest(input, { backendName: 'Pi', sessionPath });
  return runEphemeralLlmQuery(nextLocalEphemeralQueryId('callback'), request);
}

async function runMiniCompletion(prompt: string): Promise<string | null> {
  try {
    const result = await runEphemeralLlmQuery(
      nextLocalEphemeralQueryId('summary'),
      { prompt },
    );
    const text = result.text || null;
    debugLog(`[runMiniCompletion] Result: ${text ? `"${text.slice(0, 200)}"` : 'null'}`);
    return text;
  } catch (error) {
    debugLog(`[runMiniCompletion] Failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

// ============================================================
// Event Handling
// ============================================================

function extractToolExecutionMetadata(args: Record<string, unknown> | undefined): ToolExecutionMetadata | undefined {
  if (!args) return undefined;

  const intent = typeof args._intent === 'string' ? args._intent : undefined;
  const displayName = typeof args._displayName === 'string' ? args._displayName : undefined;

  if (!intent && !displayName) return undefined;

  return {
    intent,
    displayName,
    source: 'interceptor',
  };
}

function sanitizePrivatePiDiagnostics(value: unknown, inError = false, seen = new WeakSet<object>()): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    const errorField = key === 'error' || key === 'errorMessage';
    if ((errorField || (inError && key === 'message')) && typeof child === 'string') {
      (value as Record<string, unknown>)[key] = 'Private Pi request failed';
    } else if (child && typeof child === 'object') {
      sanitizePrivatePiDiagnostics(child, inError || errorField, seen);
    }
  }
}

function handleSessionEvent(event: AgentSessionEvent): void {
  if (initConfig?.privatePiModelPin && ['message_start', 'message_update', 'message_end', 'turn_end', 'agent_end',
    'auto_retry_start', 'auto_retry_end', 'compaction_start', 'compaction_end', 'summarization_retry_start', 'summarization_retry_end'].includes(event.type)) {
    sanitizePrivatePiDiagnostics(event);
  }
  let forwardedEvent: OutboundAgentEvent = event;

  // Log API errors for debugging and attach provider-native turn anchor for branch cutoffs.
  if (event.type === 'message_end') {
    const msg = event.message as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
    if (initConfig?.privatePiModelPin && msg?.errorMessage) msg.errorMessage = 'Private Pi request failed';
    if (msg?.stopReason === 'error') {
      debugLog(`API error in message_end: ${msg.errorMessage || 'unknown'}`);
    }

    if (msg?.role === 'assistant' && piSession) {
      // The SDK's post-compaction usage gate reads the journal, which is only
      // appended after this callback returns. Defer rather than report an old count.
      deferContextUsage(piSession, () => piSession, (payload) => {
        send({ type: 'event', event: { type: 'context_usage', ...payload } });
      });
      // CRITICAL: do NOT read `getLeafId()` here.
      //
      // The Pi SDK fires `message_end` synchronously BEFORE calling
      // `appendMessage(event.message)` (see `agent-session.js:_processAgentEvent`).
      // At this moment the assistant entry does not yet exist in the
      // SessionManager — `leafId` still points at the *previous* leaf, which for
      // a plain text turn is the user message that triggered the response.
      // Recording that wrong anchor and using it for `branch()` makes the next
      // turn a sibling of the assistant message, dropping the assistant reply
      // from the LLM's view of history (craft-agents-oss#782).
      //
      // Instead, attach the SDK's message id to the forwarded event so the main
      // process can correlate this turn, then queue a microtask to read the
      // correct leaf AFTER `appendMessage` has run. The microtask drains before
      // any subsequent SDK event is dispatched, so the follow-up
      // `pi_turn_anchor` event is delivered to the main process in the right
      // order (after this `message_end`, before the next event).
      const sdkMessageId = (msg as { id?: string }).id;
      if (sdkMessageId) {
        forwardedEvent = {
          ...(event as Record<string, unknown>),
          sdkMessageId,
        } as unknown as OutboundAgentEvent;

        const sessionManagerSnapshot = piSession.sessionManager;
        queueMicrotask(() => {
          // Defensive: session may have been disposed between the message_end
          // emit and the microtask drain.
          if (!piSession || piSession.sessionManager !== sessionManagerSnapshot) {
            return;
          }
          const sdkTurnAnchor = sessionManagerSnapshot.getLeafId();
          if (!sdkTurnAnchor) return;
          send({
            type: 'event',
            event: {
              type: 'pi_turn_anchor',
              sdkMessageId,
              sdkTurnAnchor,
            } as unknown as OutboundAgentEvent,
          });
        });
      }

      // Speculative prefetch: if the assistant message contains 2+ prefetchable tool calls, start
      // them all now, before executeToolCalls iterates sequentially. Each call is approved first
      // (concurrently) and only then executed with the approved input (#121).
      const content = (msg as { content?: Array<{ type: string; id?: string; name?: string; arguments?: unknown }> }).content;
      if (Array.isArray(content)) {
        // Calls recovered from text (id prefix `recovered_`) are still not prefetched: they take the
        // normal approval path (#56). Prefetch is approval-gated now, so this is no longer a
        // safety requirement; it keeps those calls on the sequential path they were designed for.
        const prefetchableToolCalls = selectPrefetchableToolCalls(content, isPrefetchableTool);
        if (prefetchableToolCalls.length >= 2 && !shutdownCommitted && preparedShutdownId === null) {
          debugLog(`Prefetching ${prefetchableToolCalls.length} parallel ${prefetchableToolCalls[0].name} calls`);
          prefetcher.start(prefetchableToolCalls);
        }
      }
    }
  }

  // Detect session MCP tool completions + enrich tool starts with canonical metadata
  if (event.type === 'tool_execution_start') {
    const toolName = event.toolName;
    if (toolName.startsWith('session__') || toolName.startsWith('mcp__session__')) {
      const mcpToolName = toolName.replace(/^(mcp__session__|session__)/, '');
      pendingSessionToolCalls.set(event.toolCallId, {
        toolName: mcpToolName,
        arguments: (event.args ?? {}) as Record<string, unknown>,
      });
    }

    const toolMetadata = extractToolExecutionMetadata((event.args ?? {}) as Record<string, unknown>);
    if (toolMetadata) {
      forwardedEvent = {
        ...event,
        toolMetadata,
      };
    }
  }

  if (event.type === 'tool_execution_end') {
    // Never leaves a prefetch entry behind (e.g. the SDK skipped the call after an abort)
    prefetcher.discard(event.toolCallId);
    const pending = pendingSessionToolCalls.get(event.toolCallId);
    if (pending) {
      pendingSessionToolCalls.delete(event.toolCallId);
      send({
        type: 'session_tool_completed',
        toolName: pending.toolName,
        args: pending.arguments,
        isError: !!event.isError,
      });
    }
  }

  if (event.type === 'message_end' && event.message.role === 'assistant' &&
      unknownPriceModelIds.has(event.message.model)) {
    forwardedEvent = { ...forwardedEvent, pricingUnknown: true } as typeof forwardedEvent;
  }

  // These boundaries already have committed SDK history; keep metadata inline
  // so agent_end cannot close the host queue before occupancy reaches it.
  if (piSession && (event.type === 'turn_end' || event.type === 'agent_end' || event.type === 'compaction_end')) {
    forwardedEvent = { ...forwardedEvent, ...readContextUsage(piSession) };
  }

  // Forward all events to main process
  send({ type: 'event', event: forwardedEvent });
}

// ============================================================
// Command Handlers
// ============================================================

/**
 * Tenant-specific endpoints (Azure OpenAI, Cloudflare AI Gateway) reach the Pi SDK
 * through env vars derived from the connection's base URL. Re-applied on runtime
 * config updates so an edited endpoint takes effect without a subprocess restart.
 */
function applyProviderEndpointEnv(config: InitMessage): void {
  const provider = config.piAuth?.provider ?? config.piAuthProvider;
  const env = providerEndpointEnv(provider, config.baseUrl);
  for (const [key, value] of Object.entries(env)) {
    process.env[key] = value;
    debugLog(`Set ${key}=${value}`);
  }
  if (provider === 'cloudflare-ai-gateway' && !env.CLOUDFLARE_GATEWAY_ID) {
    debugLog(`Cloudflare AI Gateway: base URL ${config.baseUrl ?? '(none)'} has no account/gateway id`);
  }
}

/** Craft wire auth with the provider id the Pi SDK knows (see pi-provider-ids.ts). */
function toPiAuth(piAuth: NonNullable<InitMessage['piAuth']>): NonNullable<InitMessage['piAuth']> {
  return { ...piAuth, provider: toPiProviderId(piAuth.provider) };
}

async function handleInit(msg: Extract<InboundMessage, { type: 'init' }>): Promise<void> {
  // A re-init invalidates every utility query created under the old credentials.
  ephemeralQueries.cancelAll(new EphemeralQueryCancelledError('Pi server reinitialized'));

  // Clean up any existing session from a previous init
  if (piSession) {
    if (unsubscribeEvents) {
      unsubscribeEvents();
      unsubscribeEvents = null;
    }
    piSession.dispose();
    piSession = null;
    moduleCredentialStore = null; // Reset so createAuthenticatedRuntime() creates a fresh store
    debugLog('Cleaned up existing session for re-init');
  }

  // Drop the cached runtime on every (re-)init: provider/custom-endpoint config
  // may have changed, and the next createAuthenticatedRuntime() must rebuild
  // from the new initConfig. piModelRegistry points into the same cache.
  moduleRuntimePromise = null;
  piModelRegistry = null;

  // A regional preset's requests, search included, go to the region's API whatever base URL
  // the connection has stored. Not a custom endpoint's, whatever its credential is labelled
  // with: its key goes to the endpoint alone.
  const craftProvider = msg.piAuth?.provider ?? msg.piAuthProvider;
  const regionalBaseUrl = hasCustomEndpoint(msg) ? undefined : regionalProviderBaseUrl(craftProvider);
  pinnedProviderEndpoint = craftProvider && regionalBaseUrl
    ? { provider: toPiProviderId(craftProvider), baseUrl: regionalBaseUrl }
    : null;

  // Craft's stored provider ids → Pi SDK ids, once, so every consumer below
  // (credential store, model resolution, search) sees the SDK's id.
  initConfig = {
    ...msg,
    ...(msg.piAuth ? { piAuth: toPiAuth(msg.piAuth) } : {}),
    ...(msg.piAuthProvider ? { piAuthProvider: toPiProviderId(msg.piAuthProvider) } : {}),
    ...(pinnedProviderEndpoint ? { baseUrl: pinnedProviderEndpoint.baseUrl } : {}),
  };
  resumeSessionId = msg.resumeSessionId;
  resumeSessionFile = undefined;
  requestedAutoCompaction = undefined;
  if (resumeSessionId !== undefined) {
    if (typeof resumeSessionId !== 'string' || !resumeSessionId || !msg.sessionPath) {
      throw new PiResumeError('Pi session resume failed: a session identity and session path are required');
    }
    const matches = (await PiSessionManager.listAll(join(msg.sessionPath, '.pi-sessions')))
      .filter(info => info.id === resumeSessionId);
    if (matches.length !== 1) {
      throw new PiResumeError('Pi session resume failed: expected exactly one matching journal');
    }
    resumeSessionFile = matches[0]!.path;
  }
  applyProviderEndpointEnv(initConfig);

  // Start callback server for call_llm (idempotent — skips if already running)
  await startCallbackServer();

  send({
    type: 'ready',
    sessionId: null,
    callbackPort,
    supportsIdleShutdown: true,
  });
}

async function handlePrompt(msg: Extract<InboundMessage, { type: 'prompt' }>): Promise<void> {
  const generation = abortGeneration;

  try {
    // A new prompt must not enter the stopped run while the SDK is still
    // preparing or settling it. SDK isIdle does not cover prompt preflight.
    if (stopBarrier) await stopBarrier;
    if (generation !== abortGeneration) return;
    // If proxy tools changed since last session creation, dispose and recreate.
    // This avoids calling _buildRuntime() for dynamic tool updates — instead
    // we create a fresh session via continueRecent() with all tools known upfront.
    // Not while the session still runs something (a compaction or retry after the last run):
    // disposing it would abort that, so the new tools wait for a later prompt.
    if (toolsChanged && piSession) {
      const existingSession = piSession;
      await waitForCompaction(existingSession, { timeoutMs: PROMPT_COMPACT_WAIT_MS, log: debugLog });
      if (generation !== abortGeneration) return;
      if (piSession !== existingSession || existingSession.isStreaming || existingSession.isCompacting) {
        debugLog('Tools changed while the session is busy: recreating it at a later prompt');
      } else {
        debugLog('Recreating session due to tool changes');
        const journal = piSession.sessionManager.getSessionFile();
        if (journal && existsSync(journal)) {
          resumeSessionId = piSession.sessionId;
          resumeSessionFile = journal;
        }
        if (unsubscribeEvents) {
          unsubscribeEvents();
          unsubscribeEvents = null;
        }
        piSession.dispose();
        piSession = null;
      }
    }

    const session = await ensureSession();
    if (generation !== abortGeneration) return;

    // Wait for any in-flight auto-compaction to avoid race (craft-agents-oss#464)
    const compactionWait = await waitForCompaction(session, { timeoutMs: PROMPT_COMPACT_WAIT_MS, log: debugLog });
    if (generation !== abortGeneration) return;
    if (compactionWait.timedOut) {
      debugLog('Proceeding with prompt while the compaction flag is still set');
    }

    // Fire prompt — use followUp when session is already streaming so the
    // message is queued instead of throwing "Agent is already processing".
    currentUserMessage = msg.message;
    if (msg.systemPrompt) piSessionPromptOverride?.set(msg.systemPrompt);
    if (unsubscribeEvents) unsubscribeEvents();
    unsubscribeEvents = session.subscribe(handleSessionEvent);
    await promptGeneration.run(generation, () => session.prompt(msg.message, {
      images: msg.images && msg.images.length > 0 ? msg.images : undefined,
      streamingBehavior: 'followUp',
    }));
  } catch (error) {
    if (generation !== abortGeneration) return;
    if (error instanceof PiResumeError) {
      failResume(error);
      return;
    }
    const errorMsg = initConfig?.privatePiModelPin ? 'Private Pi request failed' : error instanceof Error ? error.message : String(error);

    // No wrapper-side overflow recovery here. The Pi SDK's _checkCompaction
    // already runs `_runAutoCompaction("overflow", true)` on overflow and
    // calls agent.continue() to retry once. Running our own session.compact()
    // in parallel raced against the SDK and is the documented cause of the
    // AbortController crash in `_runAutoCompaction` (see
    // plans/fix-pi-gpt-compaction.md). PiEventAdapter holds the Craft event
    // queue open across the SDK's recovery flow so the recovered turn
    // reaches the UI.

    debugLog(`Prompt failed: ${errorMsg}`);
    send({ type: 'error', message: errorMsg, code: 'prompt_error' });
    // Send synthetic agent_end so the main process event queue unblocks.
    // willRetry: false — this is the terminal error path, no retry follows.
    send({ type: 'event', event: { type: 'agent_end', messages: [], willRetry: false } });
  }
}

function handleRegisterTools(msg: Extract<InboundMessage, { type: 'register_tools' }>): void {
  // The main process sends the whole set: a tool it leaves out (a source turned off) is dropped
  const changed = JSON.stringify(msg.tools) !== JSON.stringify(proxyToolDefs);
  proxyToolDefs = msg.tools;
  debugLog(`Registered ${msg.tools.length} proxy tools${changed ? '' : ' (unchanged)'}: ${msg.tools.map(t => t.name).join(', ')}`);

  // If session exists, mark for recreation on next prompt.
  // Don't dispose mid-generation — the flag is checked in handlePrompt().
  if (piSession && changed) {
    toolsChanged = true;
    debugLog('Proxy tools changed — session will be recreated on next prompt');
  }
}

function handleToolExecuteResponse(msg: Extract<InboundMessage, { type: 'tool_execute_response' }>): void {
  const pending = pendingToolExecutions.get(msg.requestId);
  if (pending) {
    pendingToolExecutions.delete(msg.requestId);
    pending.resolve(msg.result);
  } else {
    debugLog(`No pending tool execution for requestId: ${msg.requestId}`);
  }
}

function handlePreToolUseResponse(msg: Extract<InboundMessage, { type: 'pre_tool_use_response' }>): void {
  const pending = pendingPreToolUse.get(msg.requestId);
  if (pending) {
    pendingPreToolUse.delete(msg.requestId);
    pending.resolve({ action: msg.action, input: msg.input, reason: msg.reason });
  } else {
    debugLog(`No pending pre_tool_use for requestId: ${msg.requestId}`);
  }
}

function handleCancelEphemeralQuery(
  msg: Extract<InboundMessage, { type: 'cancel_ephemeral_query' }>,
): void {
  const cancelled = ephemeralQueries.cancel(
    msg.id,
    new EphemeralQueryCancelledError(`Ephemeral query cancelled by host: ${msg.id}`),
  );
  debugLog(`${cancelled ? 'Cancelled' : 'No active'} ephemeral query: ${msg.id}`);
}

function handleAbort(): Promise<void> {
  abortGeneration++;
  compactionEpoch++;
  const previousBarrier = stopBarrier;
  const previousPrompts = [...promptRuns];
  const aborting = piSession
    ? piSession.abort().catch(error => {
      debugLog(`Abort failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    : Promise.resolve();

  // Reject all pending pre-tool-use requests
  for (const [, pending] of pendingPreToolUse) {
    pending.resolve({ action: 'block', reason: 'Aborted' });
  }
  pendingPreToolUse.clear();

  // Clear speculative prefetch entries (their approvals were just blocked above, so nothing starts
  // afterwards); in-flight prefetches resolve but are never consumed
  prefetcher.clear();
  const barrier = Promise.allSettled([aborting, ...previousPrompts, ...(previousBarrier ? [previousBarrier] : [])])
    .then(() => {});
  stopBarrier = barrier;
  void barrier.then(() => { if (stopBarrier === barrier) stopBarrier = null; });
  return barrier;
}

async function handleMiniCompletion(msg: Extract<InboundMessage, { type: 'mini_completion' }>): Promise<void> {
  if (initConfig?.privatePiModelPin) {
    send({ type: 'mini_completion_result', id: msg.id, text: null });
    return;
  }
  // Call queryLlm directly (not runMiniCompletion) so auth errors propagate
  // as 'error' messages instead of being swallowed and returned as null.
  // runMiniCompletion is kept for the summarize callback where null is acceptable.
  try {
    const result = await runEphemeralLlmQuery(msg.id, { prompt: msg.prompt });
    send({ type: 'mini_completion_result', id: msg.id, text: result.text || null });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[handleMiniCompletion] Error: ${errorMsg}`);
    if (isEphemeralQueryCancellation(error)) {
      // Mini completions are best-effort; preserve their null-on-timeout contract.
      send({ type: 'mini_completion_result', id: msg.id, text: null });
    } else {
      send({ type: 'error', id: msg.id, message: errorMsg, code: 'mini_completion_error' });
    }
  }
}

// INVARIANT: the full LLMQueryRequest shape must pass through this RPC unchanged.
// Adding a field to LLMQueryRequest? Nothing to do here — we pass `msg.request`
// to queryLlm() verbatim. But verify queryLlm() actually honors the new field;
// request-propagation + request-honoring are independent (see #596).
async function handleLlmQuery(msg: Extract<InboundMessage, { type: 'llm_query' }>): Promise<void> {
  if (initConfig?.privatePiModelPin) {
    send({ type: 'llm_query_result', id: msg.id, result: null, errorMessage: 'Private Pi utility queries are unavailable' });
    return;
  }
  try {
    const result = await runEphemeralLlmQuery(msg.id, msg.request);
    send({ type: 'llm_query_result', id: msg.id, result });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[handleLlmQuery] Error: ${errorMsg}`);
    // Dual-emit: the generic `error` channel drives main-process OAuth
    // auth-refresh detection (centralized in PiAgent), while the targeted
    // `llm_query_result` rejects only this pending call.
    send({ type: 'error', id: msg.id, message: errorMsg, code: 'llm_query_error' });
    send({ type: 'llm_query_result', id: msg.id, result: null, errorMessage: errorMsg, errorCode: 'llm_query_error' });
  }
}

async function handleEnsureSessionReady(msg: Extract<InboundMessage, { type: 'ensure_session_ready' }>): Promise<void> {
  const session = await ensureSession();
  send({
    type: 'ensure_session_ready_result',
    id: msg.id,
    sessionId: session.sessionId || null,
  });
}

async function handleCompact(msg: Extract<InboundMessage, { type: 'compact' }>): Promise<void> {
  if (initConfig?.privatePiModelPin) {
    send({ type: 'compact_result', id: msg.id, success: false, errorMessage: 'Private Pi compaction is unavailable' });
    return;
  }
  const epoch = compactionEpoch;
  const startedAt = Date.now();
  try {
    const session = await ensureSession();
    // Serialize manual /compact behind an in-flight auto-compaction. Public
    // session.compact() calls agent.abort() and uses its own controller; if
    // it runs while _runAutoCompaction is suspended, agent state churns and
    // the SDK's race surface widens. The wait is capped well under the host's
    // 300 s RPC deadline: a stuck compaction used to eat the whole budget
    // before compact() even started (craft-agents-oss#1060). Proceeding after
    // the cap is deliberate, since compact() begins with abort() and thereby
    // cancels the stale compaction.
    const wait = await waitForCompaction(session, { timeoutMs: MANUAL_COMPACT_WAIT_MS, log: debugLog });
    if (piSession !== session || epoch !== compactionEpoch) throw new Error('Compaction aborted or session replaced');
    debugLog(
      `[compact] Starting manual compaction after ${wait.waitedMs}ms wait` +
        (wait.timedOut ? ' (prior compaction still flagged; compact() aborts it)' : ''),
    );
    const result = await session.compact(msg.customInstructions);
    if (piSession !== session || epoch !== compactionEpoch) throw new Error('Compaction aborted or session replaced');
    debugLog(`[compact] Done in ${Date.now() - startedAt}ms: ${result.tokensBefore} -> ~${result.estimatedTokensAfter} tokens`);
    send({
      type: 'compact_result',
      id: msg.id,
      success: true,
      result: {
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
        estimatedTokensAfter: result.estimatedTokensAfter,
        ...readContextUsage(session),
      },
    });
  } catch (error) {
    if (error instanceof PiResumeError) throw error;
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[compact] Failed after ${Date.now() - startedAt}ms: ${errorMsg}`);
    send({
      type: 'compact_result',
      id: msg.id,
      success: false,
      errorMessage: errorMsg,
    });
  }
}

async function handleSetAutoCompaction(msg: Extract<InboundMessage, { type: 'set_auto_compaction' }>): Promise<void> {
  try {
    if (typeof msg.enabled !== 'boolean') throw new Error('Auto-compaction enabled must be a boolean');
    if (initConfig?.privatePiModelPin && msg.enabled) throw new Error('Private Pi auto-compaction is unavailable');
    // Startup can set a default without creating an empty conversation.
    // Other callers retain the session validation this command has always done.
    const session = msg.deferSession ? piSession : await ensureSession();
    session?.setAutoCompactionEnabled(msg.enabled);
    requestedAutoCompaction = msg.enabled;
    send({
      type: 'set_auto_compaction_result',
      id: msg.id,
      success: true,
      enabled: session?.autoCompactionEnabled ?? msg.enabled,
    });
  } catch (error) {
    if (error instanceof PiResumeError) throw error;
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_auto_compaction] Failed: ${errorMsg}`);
    send({
      type: 'set_auto_compaction_result',
      id: msg.id,
      success: false,
      enabled: msg.enabled,
      errorMessage: errorMsg,
    });
  }
}

async function handleUpdateRuntimeConfig(msg: RuntimeConfigUpdateMessage): Promise<void> {
  try {
    if (!initConfig) {
      throw new Error('Runtime config update received before init');
    }

    initConfig = {
      ...initConfig,
      model: msg.model,
      providerType: msg.providerType ?? initConfig.providerType,
      authType: msg.authType ?? initConfig.authType,
      baseUrl: pinnedProviderEndpoint?.baseUrl ?? msg.baseUrl,
      customEndpoint: msg.customEndpoint,
      customModels: msg.customModels,
    };
    applyProviderEndpointEnv(initConfig);
    // The base URL and protocol change in place, so whether the credential may sit in
    // the Pi store can too.
    if (moduleCredentialStore) {
      await syncPiCredentialStore(moduleCredentialStore, initConfig, debugLog);
    }

    if (piModelRegistry) {
      if (unknownPriceModelIds.size) piModelRegistry.unregisterProvider('anthropic');
      unknownPriceModelIds = new Set();
      if (initConfig.piAuthProvider === 'anthropic' && initConfig.authType === 'api_key' && !initConfig.baseUrl && !initConfig.customEndpoint) {
        unknownPriceModelIds = registerDiscoveredAnthropicModels(piModelRegistry, initConfig.customModels ?? []);
      }
    }

    if (piModelRegistry && initConfig.baseUrl?.trim() && initConfig.customEndpoint) {
      const modelEntries: CustomEndpointModelEntry[] = (initConfig.customModels?.length
        ? initConfig.customModels
        : [initConfig.model || 'default']
      ).map(normalizeCustomEndpointModelEntry);

      customEndpointModelIds = new Set();
      customModelOverrides.clear();
      registerCustomEndpointModels(piModelRegistry, initConfig.customEndpoint.api, initConfig.baseUrl.trim(), modelEntries);
    }

    if (piSession && piModelRegistry) {
      const customEndpointOnly = hasCustomEndpoint(initConfig);
      let piModel = resolvePiModel(piModelRegistry, msg.model, connectionPiProvider(initConfig), customEndpointOnly);
      if (!piModel && customEndpointOnly) {
        piModel = registerCustomEndpointModel(piModelRegistry, msg.model);
        debugLog(`[runtime_config] Dynamically registered custom endpoint model: ${stripPiPrefix(msg.model)}`);
      }

      if (!piModel) {
        throw new Error(`Could not resolve model after runtime update: ${msg.model}`);
      }

      await piSession.setModel(piModel);
      setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
      debugLog(`[runtime_config] Updated runtime config and active model: ${piModel.provider}/${piModel.id}`);
    } else {
      debugLog('[runtime_config] Stored update; no active session/model registry yet');
    }

    send({ type: 'update_runtime_config_result', id: msg.id, success: true, updated: true });
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[runtime_config] Failed: ${errorMsg}`);
    send({ type: 'update_runtime_config_result', id: msg.id, success: false, updated: false, errorMessage: errorMsg });
  }
}

async function handleSetModel(msg: Extract<InboundMessage, { type: 'set_model' }>): Promise<void> {
  debugLog(`[set_model] Received: ${msg.model}`);
  if (typeof msg.model !== 'string' || !msg.model.trim()) return;
  if (!piSession || !piModelRegistry) {
    if (!piSession && initConfig) initConfig.model = msg.model;
    debugLog(`[set_model] No active session or model registry`);
    return;
  }
  const customEndpointOnly = hasCustomEndpoint(initConfig);
  let piModel = resolvePiModel(piModelRegistry, msg.model, connectionPiProvider(initConfig), customEndpointOnly);

  // For custom endpoints, dynamically register unknown models so mid-session switching works.
  // Uses registerCustomEndpointModels which accumulates into the existing model set
  // (registerProvider replaces, so we track all IDs and re-register the full set).
  if (!piModel && customEndpointOnly) {
    piModel = registerCustomEndpointModel(piModelRegistry, msg.model);
    debugLog(`[set_model] Dynamically registered custom endpoint model: ${stripPiPrefix(msg.model)}`);
  }

  if (!piModel) {
    debugLog(`[set_model] Could not resolve model: ${msg.model}`);
    setInterceptorApiHints(undefined);
    return;
  }
  try {
    await piSession.setModel(piModel);
    setInterceptorApiHints(piModel as { api?: string; provider?: string; baseUrl?: string });
    // Keep initConfig.model current so downstream consumers that read it (e.g. the web-search
    // provider's model derivation, #1023) reflect the switch — setModel alone didn't update it.
    if (initConfig) initConfig.model = msg.model;
    debugLog(`[set_model] Model changed to: ${msg.model} (resolved: ${piModel.provider}/${piModel.id})`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_model] Failed to set model: ${errorMsg}`);
  }
}

async function handleSetThinkingLevel(msg: Extract<InboundMessage, { type: 'set_thinking_level' }>): Promise<void> {
  debugLog(`[set_thinking_level] Received: ${msg.level}`);

  const piLevel = typeof msg.level === 'string' && Object.hasOwn(THINKING_TO_PI, msg.level)
    ? THINKING_TO_PI[msg.level as keyof typeof THINKING_TO_PI] : undefined;
  if (!piLevel) {
    debugLog(`[set_thinking_level] No Pi mapping for level: ${msg.level}`);
    return;
  }

  if (!piSession) {
    if (initConfig) initConfig.thinkingLevel = msg.level;
    debugLog('[set_thinking_level] Stored for the next session');
    return;
  }

  try {
    piSession.setThinkingLevel(piLevel);
    if (initConfig) initConfig.thinkingLevel = msg.level;
    debugLog(`[set_thinking_level] Thinking level changed to: ${msg.level} (mapped: ${piLevel})`);
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    debugLog(`[set_thinking_level] Failed to set thinking level: ${errorMsg}`);
  }
}

function handleShutdown(): void {
  debugLog('Shutdown requested');

  // Abort utility sessions independently from the main chat session.
  ephemeralQueries.cancelAll(new EphemeralQueryCancelledError('Pi server shutting down'));

  // Unsubscribe events
  if (unsubscribeEvents) {
    unsubscribeEvents();
    unsubscribeEvents = null;
  }

  // Dispose session
  if (piSession) {
    piSession.dispose();
    piSession = null;
  }

  // Stop callback server
  stopCallbackServer();

  // Reject pending promises
  for (const [, pending] of pendingPreToolUse) {
    pending.resolve({ action: 'block', reason: 'Server shutting down' });
  }
  pendingPreToolUse.clear();

  for (const [, pending] of pendingToolExecutions) {
    pending.resolve({ content: 'Server shutting down', isError: true });
  }
  pendingToolExecutions.clear();

  process.exit(0);
}

// ============================================================
// Main JSONL Reader Loop
// ============================================================

async function processMessage(msg: InboundMessage): Promise<void> {
  switch (msg.type) {
    case 'init':
      await handleInit(msg);
      break;

    case 'prompt': {
      const run = handlePrompt(msg);
      promptRuns.add(run);
      try { await run; } finally { promptRuns.delete(run); }
      break;
    }

    case 'register_tools':
      handleRegisterTools(msg);
      break;

    case 'tool_execute_response':
      handleToolExecuteResponse(msg);
      break;

    case 'pre_tool_use_response':
      handlePreToolUseResponse(msg);
      break;

    case 'large_result_gate_response':
      largeResultGate.handleResponse(msg.requestId, msg.excerpt);
      break;

    case 'abort':
      await handleAbort();
      break;

    case 'mini_completion':
      await handleMiniCompletion(msg);
      break;

    case 'llm_query':
      await handleLlmQuery(msg);
      break;

    case 'cancel_ephemeral_query':
      handleCancelEphemeralQuery(msg);
      break;

    case 'ensure_session_ready':
      await handleEnsureSessionReady(msg);
      break;

    case 'set_model':
      if (initConfig?.privatePiModelPin) break;
      await handleSetModel(msg);
      break;

    case 'set_thinking_level':
      await handleSetThinkingLevel(msg);
      break;

    case 'compact':
      await handleCompact(msg);
      break;

    case 'set_auto_compaction':
      await handleSetAutoCompaction(msg);
      break;

    case 'update_runtime_config':
      if (initConfig?.privatePiModelPin) {
        send({ type: 'update_runtime_config_result', id: msg.id, success: false, updated: false, errorMessage: 'Private Pi runtime is pinned' });
        break;
      }
      await handleUpdateRuntimeConfig(msg);
      break;

    case 'steer':
      if (initConfig?.privatePiModelPin) break;
      if (piSession) {
        debugLog(`Steering with: "${msg.message.slice(0, 100)}"`);
        await piSession.steer(msg.message);
      } else {
        debugLog('Steer ignored — no active session');
      }
      break;

    case 'token_update':
      if (initConfig?.privatePiModelPin) break;
      if (moduleCredentialStore) {
        const piAuth = toPiAuth(msg.piAuth);
        if (initConfig) {
          initConfig.piAuth = piAuth;
        }
        // Same rules as at runtime creation: only the connection's provider authenticates,
        // and a custom endpoint's key stays out of the store.
        await syncPiCredentialStore(moduleCredentialStore, initConfig, debugLog);
        debugLog(`Updated ${piAuth.credential.type} credential for provider: ${piAuth.provider}`);
      } else {
        debugLog('token_update received but no credential store initialized');
      }
      break;

    case 'shutdown':
      handleShutdown();
      break;

    case 'shutdown_if_idle':
      if (typeof msg.id !== 'string' || !msg.id) break;
      // The SDK keeps an empty session solely in memory until its first conversation
      // message. Retiring it would publish an identity that cannot be reopened.
      const journal = piSession?.sessionManager.getSessionFile();
      if (preparedShutdownId !== null || activeCommands || activeCallbackRequests || activeToolExecutions || ephemeralQueries.size ||
          pendingPreToolUse.size || pendingToolExecutions.size || pendingSessionToolCalls.size || prefetcher.size ||
          (piSession && (!journal || !existsSync(journal))) ||
          (piSession && (!piSession.isIdle || piSession.isRetrying))) {
        send({ type: 'idle_shutdown_deferred', id: msg.id });
      } else {
        preparedShutdownId = msg.id;
        send({ type: 'idle_shutdown_ready', id: msg.id });
      }
      break;

    case 'commit_idle_shutdown':
      if (preparedShutdownId !== null && msg.id === preparedShutdownId) {
        shutdownCommitted = true;
        process.stdout.write('', () => handleShutdown());
      }
      break;

    case 'cancel_idle_shutdown':
      if (preparedShutdownId !== null && msg.id === preparedShutdownId) preparedShutdownId = null;
      break;

    default:
      debugLog(`Unknown message type: ${(msg as any).type}`);
  }
}

function main(): void {
  debugLog('Pi agent server starting');

  const rl = createInterface({ input: process.stdin });

  rl.on('line', (line: string) => {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line) as InboundMessage;
      if (shutdownCommitted) return;
      const handshake = msg.type === 'shutdown_if_idle' || msg.type === 'commit_idle_shutdown' || msg.type === 'cancel_idle_shutdown';
      if (!handshake) preparedShutdownId = null;
      const counted = msg.type !== 'shutdown' && !handshake;
      if (counted) activeCommands++;
      processMessage(msg).catch((error) => {
        if (error instanceof PiResumeError) {
          failResume(error);
          return;
        }
        const errorMsg = error instanceof Error ? error.message : String(error);
        debugLog(`Error processing message: ${errorMsg}`);
        send({ type: 'error', message: errorMsg });
        if (msg.type === 'init') {
          shutdownCommitted = true;
          stopCallbackServer();
          process.stdin.pause();
          process.stdout.write('', () => process.exit(1));
        }
      }).finally(() => {
        if (counted) activeCommands--;
      });
    } catch (parseError) {
      debugLog(`Failed to parse JSONL: ${parseError}`);
    }
  });

  rl.on('close', () => {
    if (shutdownCommitted) return;
    debugLog('stdin closed, shutting down');
    handleShutdown();
  });

  // Handle unexpected errors — process state is unreliable after these,
  // so we attempt to report and then exit immediately.
  // send() is wrapped in try/catch because stdout itself may be broken
  // (e.g. EFAULT from a closed pipe), and we must not let the error
  // report trigger another uncaughtException (which would loop).
  process.on('uncaughtException', (error) => {
    debugLog(`Uncaught exception: ${error.message}`);
    try {
      send({ type: 'error', message: `Uncaught exception: ${error.message}`, code: 'uncaught' });
    } catch {
      // stdout may be broken — swallow to avoid re-triggering
    }
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    debugLog(`Unhandled rejection: ${msg}`);
    try {
      send({ type: 'error', message: `Unhandled rejection: ${msg}`, code: 'unhandled_rejection' });
    } catch {
      // stdout may be broken — swallow to avoid re-triggering
    }
    process.exit(1);
  });
}

main();
