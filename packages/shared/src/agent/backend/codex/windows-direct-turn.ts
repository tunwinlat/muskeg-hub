import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { AgentEvent, AgentEventUsage } from '@craft-agent/core/types';
import type { PreparedWindowsDirectRuntime } from '../windows-direct/runtime.ts';
import { windowsDosPath } from '../windows-direct/trust.ts';
import type { PermissionCallback } from '../types.ts';
import type { CodexAppServerClient } from './app-server-client.ts';
import { nativeCodexAuthGeneration } from './auth-change.ts';
import { tryAcquireWindowsDirectCodexLease } from './windows-direct-lease.ts';
import { CodexTurnEventMapper, fileChangeCards } from './event-mapper.ts';
import { startCodexSessionClient } from './session-client.ts';
import { nativeCodexSessionHost, type NativeCodexHost } from './session-runtime.ts';

export const DIRECT_CODEX_ID_PREFIX = 'codex-windows-direct:';
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const heldSessions = new Set<string>();
const PRIVATE_DISABLED_FEATURES = ['hooks', 'memories', 'external_agent_memory_import',
  'apps', 'plugins', 'remote_plugin', 'browser_use', 'computer_use'];

/** Closed until installed Windows, managed policy, and consent-route binding are qualified. */
export function windowsDirectPrivateCodexQualified(): boolean { return false; }

/** Non-null requirements need separate qualification, including experimental hook fields. */
export function assertNoManagedRequirements(reply: unknown): void {
  const result = object(reply);
  if (!result || !Object.hasOwn(result, 'requirements')) throw new Error('Codex managed requirements are unavailable.');
  if (result.requirements === null) return;
  throw new Error('Codex managed requirements are unavailable for this private turn.');
}

type RecordValue = Record<string, unknown>;
const object = (value: unknown): RecordValue | undefined => value && typeof value === 'object' && !Array.isArray(value)
  ? value as RecordValue : undefined;
const pathIdentity = (path: string) => process.platform === 'win32' ? windowsDosPath(path).toLowerCase() : path;

/** The pinned server must explicitly acknowledge the isolated tool catalog and reviewer. */
export function confirmDirectPrivateThread(reply: unknown, expected: { cwd: string; model: string; provider: string }): string {
  const result = object(reply);
  const thread = object(result?.thread);
  const id = thread?.id;
  const sandbox = object(result?.sandbox);
  if (typeof id !== 'string' || !UUID.test(id) || result?.approvalsReviewer !== 'user' ||
      result?.isolatedDynamicTools !== true || thread?.ephemeral !== true || thread.path !== null ||
      thread.forkedFromId !== null || thread.parentThreadId !== null || !Array.isArray(thread.turns) || thread.turns.length !== 0 ||
      typeof thread.cwd !== 'string' || pathIdentity(thread.cwd) !== pathIdentity(expected.cwd) ||
      typeof result?.cwd !== 'string' || pathIdentity(result.cwd) !== pathIdentity(expected.cwd) ||
      thread.model !== expected.model || result.model !== expected.model ||
      thread.modelProvider !== expected.provider || result.modelProvider !== expected.provider ||
      result.approvalPolicy !== 'untrusted' || sandbox?.type !== 'readOnly' || sandbox.networkAccess !== false ||
      !Array.isArray(result.instructionSources) || result.instructionSources.length !== 0) {
    throw new Error('Codex did not confirm the private thread and restricted policy.');
  }
  return id;
}

async function commitNewFile(path: string, content: string) {
  // An interrupted first-start or binding file is never replaced by another launch.
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(content, 'utf8'); await file.sync(); }
  finally { await file.close(); }
}

async function readOwnedFile(path: string): Promise<string> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 16_384) throw new Error('Codex thread binding is unavailable.');
  return readFile(path, 'utf8');
}

interface DirectTurnOptions {
  host: NativeCodexHost;
  runtime: PreparedWindowsDirectRuntime;
  workspaceId: string;
  sessionId: string;
  savedId: string | null;
  /** Server-owned first-start claim; absence selects the existing public path. */
  privateFirstStart?: () => Promise<boolean>;
  text: string;
  model?: string;
  stop: AbortSignal;
  isCurrent(): boolean;
  onThread(id: string): void;
  onEvent(event: AgentEvent): void;
  approve(request: Omit<Parameters<PermissionCallback>[0], 'requestId'>, current: () => boolean): Promise<boolean>;
}

function profileIdentity(accountReply: RecordValue | undefined): string {
  const account = object(accountReply?.account);
  if (account?.type === 'chatgpt' && typeof account.email === 'string' && account.email && account.email.length < 1024) {
    const workspace = typeof account.workspaceName === 'string' ? account.workspaceName : null;
    const workspaceId = typeof account.workspaceId === 'string' ? account.workspaceId : null;
    return createHash('sha256').update(JSON.stringify([account.email.toLowerCase(), workspace, workspaceId])).digest('hex');
  }
  // Codex can use a configured provider that does not require OpenAI auth.
  if (accountReply?.account === null && accountReply.requiresOpenaiAuth === false) return 'no-openai-account';
  throw new Error('Sign in to the local Codex account before starting this conversation.');
}

/** Direct Windows owns one app-server per turn and never forwards Hub context or tool registrations. */
export async function runWindowsDirectCodex(options: DirectTurnOptions): Promise<AgentEventUsage | undefined> {
  const release = tryAcquireWindowsDirectCodexLease();
  if (!release) throw new Error('The Windows Codex account or another direct turn is active.');
  let deferred = false;
  try {
    return await runOwnedWindowsDirectCodex(options, exited => {
      deferred = true;
      void exited.then(release, () => { /* Keep the lease without retirement evidence. */ });
    });
  } finally { if (!deferred) release(); }
}

async function runOwnedWindowsDirectCodex(options: DirectTurnOptions, retainUntilExit: (exited: Promise<void>) => void): Promise<AgentEventUsage | undefined> {
  const { host, runtime, stop } = options;
  const accountGeneration = nativeCodexAuthGeneration();
  let retired = false;
  const current = () => {
    try {
      return !retired && !!accountGeneration && nativeCodexAuthGeneration() === accountGeneration &&
        !runtime.signal.aborted && runtime.isCurrent() && options.isCurrent();
    }
    catch { return false; }
  };
  const live = () => !stop.aborted && current();
  const requireLive = () => { if (!live()) throw new Error('The Windows Codex turn is no longer authorized.'); };
  requireLive();
  if (options.privateFirstStart && options.savedId !== null) throw new Error('Private Codex cannot resume a previous thread.');
  if (options.savedId !== null && (!options.savedId.startsWith(DIRECT_CODEX_ID_PREFIX) ||
      !UUID.test(options.savedId.slice(DIRECT_CODEX_ID_PREFIX.length)))) {
    throw new Error('The saved session is not a Windows direct Codex conversation.');
  }
  if (!options.workspaceId || !options.sessionId || !runtime.runtimeIdentity || !isAbsolute(host.profileDir) ||
      pathIdentity(await realpath(host.executable)) !== pathIdentity(runtime.executable)) {
    throw new Error('Windows direct Codex requires the approved bundled runtime.');
  }
  requireLive();
  const profile = await realpath(host.profileDir);
  const key = createHash('sha256').update(JSON.stringify([pathIdentity(profile), options.workspaceId, options.sessionId])).digest('hex');
  if (heldSessions.has(key)) throw new Error('The local Codex session is still active.');
  heldSessions.add(key);
  const spawnCancel = new AbortController();
  const finished = Promise.withResolvers<void>();
  const turnReady = Promise.withResolvers<void>();
  const changes = new Map<string, string>();
  const approvals = new Set<string>();
  const early: Array<[string, unknown]> = [];
  let client: CodexAppServerClient | undefined;
  let threadId: string | undefined, turnId: string | undefined;
  let mapper: CodexTurnEventMapper | undefined;
  let interruption: Promise<void> | undefined;
  let retirementUnverified = false;
  let watching: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let turnIssued = false;
  const authorityLost = () => {
    retired = true;
    spawnCancel.abort();
    client?.close();
    finished.resolve();
  };
  const interrupt = () => {
    interruption ??= (async () => {
      if (turnIssued && !turnId) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try { await Promise.race([turnReady.promise, new Promise<void>(resolve => { timer = setTimeout(resolve, 500); })]); }
        finally { clearTimeout(timer); }
      }
      if (client && threadId && turnId && !client.isClosed && current()) {
        await client.request('turn/interrupt', { threadId, turnId }, 1_500).catch(() => undefined);
      }
      authorityLost();
    })();
    finished.resolve();
  };
  runtime.signal.addEventListener('abort', authorityLost, { once: true });
  stop.addEventListener('abort', interrupt, { once: true });
  if (runtime.signal.aborted) authorityLost();
  if (stop.aborted) interrupt();

  const onNotification = (method: string, raw: unknown) => {
    const p = object(raw);
    if (!p || !threadId || !live() || !turnIssued || p.threadId !== threadId) return;
    if (!turnId) { if (early.length < 128) early.push([method, raw]); else authorityLost(); return; }
    if ((object(p.turn)?.id ?? p.turnId) !== turnId || !mapper) return;
    const item = object(p.item);
    if ((method === 'item/started' || method === 'item/fileChange/patchUpdated') && typeof (item?.id ?? p.itemId) === 'string') {
      const id = (item?.id ?? p.itemId) as string;
      if (item?.type === 'fileChange' || method === 'item/fileChange/patchUpdated') {
        if (changes.size >= 64 && !changes.has(id)) return authorityLost();
        const cards = fileChangeCards(item ?? { id, changes: p.changes });
        const paths = cards.flatMap(card => card.input.move_path
          ? [card.input.file_path, card.input.move_path] : [card.input.file_path]);
        if (paths.length > 0 && paths.length <= 20 && paths.every(path =>
          typeof path === 'string' && path.length > 0 && path.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(path))) {
          const label = paths.join(', ');
          if (label.length <= 4096) changes.set(id, label);
          else changes.delete(id);
        } else changes.delete(id);
      }
    }
    if (method === 'item/completed' && item?.type === 'fileChange' && typeof item.id === 'string') changes.delete(item.id);
    for (const event of mapper.map(method, raw)) options.onEvent(event);
    if (mapper.outcome) finished.resolve();
  };

  try {
    watching = setInterval(() => { if (!current()) authorityLost(); }, 100);
    watching.unref?.();
    timeout = setTimeout(authorityLost, 60 * 60_000);
    timeout.unref?.();
    if (options.privateFirstStart) {
      if (!await options.privateFirstStart()) throw new Error('Private Codex first start is unavailable.');
      requireLive();
    }
    const directory = join(profile, 'muskeg-hub-direct-threads');
    if (!options.privateFirstStart) {
      try { await mkdir(directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (pathIdentity(await realpath(directory)) !== pathIdentity(directory)) throw new Error('Codex thread storage is unavailable.');
    }
    requireLive();
    client = await startCodexSessionClient(
      nativeCodexSessionHost({ ...host, executable: runtime.executable, profileDir: profile,
        ...(options.privateFirstStart && { enabledFeatures: host.enabledFeatures?.filter(feature =>
          !PRIVATE_DISABLED_FEATURES.includes(feature)) }),
      }, {
        worker: true, extraDisabled: options.privateFirstStart ? PRIVATE_DISABLED_FEATURES : ['memories', 'external_agent_memory_import'],
      }),
      runtime.cwd,
      async (method, raw, origin) => {
        if (options.privateFirstStart) {
          if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) return { decision: 'decline' };
          throw new Error('This request is unavailable in private Codex turns.');
        }
        if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
          throw new Error('This request is unavailable in direct Codex sessions.');
        }
        const declined = { decision: 'decline' };
        const params = object(raw);
        if (!turnId && turnIssued && live()) await turnReady.promise;
        const owned = () => live() && !mapper?.outcome && client === origin && !origin.isClosed &&
          !!threadId && !!turnId && params?.threadId === threadId && params.turnId === turnId;
        if (!owned() || !params || params.additionalPermissions != null || params.grantRoot != null) return declined;
        if (typeof params.itemId !== 'string' || !params.itemId || params.itemId.length > 256 ||
            (params.approvalId != null && (typeof params.approvalId !== 'string' || params.approvalId.length > 256))) return declined;
        const approvalKey = JSON.stringify([method, params.itemId, params.approvalId]);
        if (approvals.size >= 64 || approvals.has(approvalKey)) return declined;
        let request: Omit<Parameters<PermissionCallback>[0], 'requestId'>;
        if (method === 'item/commandExecution/requestApproval') {
          const command = params.command;
          if (params.kind === 'writeStdin' || typeof command !== 'string' || !command || command.length > 4096) return declined;
          if (params.cwd && typeof params.cwd === 'string' && pathIdentity(params.cwd) !== pathIdentity(runtime.cwd)) return declined;
          request = { toolName: 'Bash', type: 'bash', command, description: 'Codex requests approval to run this command.', canRemember: false };
        } else {
          const paths = typeof params.itemId === 'string' ? changes.get(params.itemId) : undefined;
          if (!paths) return declined;
          request = { toolName: 'Edit', type: 'file_write', description: `Codex requests approval to change ${paths}.`, canRemember: false };
        }
        approvals.add(approvalKey);
        const accepted = await options.approve(request, owned);
        return accepted && owned() ? { decision: 'accept' } : declined;
      },
      {
        signal: AbortSignal.any([spawnCancel.signal, runtime.signal]),
        windowsDirect: { ...runtime, operation: 'turn', isCurrent: current },
      },
    );
    client.onNotification(onNotification);
    client.onClose(() => finished.resolve());
    requireLive();
    const identity = profileIdentity(object(await client.request('account/read', { refreshToken: false })));
    const effectiveConfig = object(object(await client.request('config/read', { cwd: runtime.cwd }))?.config);
    if (!effectiveConfig) throw new Error('Codex did not confirm its configuration.');
    // An unchanged account alone cannot prove that this profile still routes
    // inference to the same provider. Store only a digest of the effective
    // config, which can contain provider credentials and endpoint details.
    const configIdentity = createHash('sha256').update(JSON.stringify([
      effectiveConfig.model_provider, effectiveConfig.model_providers, effectiveConfig.openai_base_url,
      effectiveConfig.chatgpt_base_url, effectiveConfig.config_server, effectiveConfig.forced_chatgpt_workspace_id,
    ], (_, value) => {
      const record = object(value);
      if (!record) return value;
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
    })).digest('hex');
    const rawExclude = object(effectiveConfig.shell_environment_policy)?.exclude ?? [];
    if (!Array.isArray(rawExclude) || rawExclude.length > 256 ||
        rawExclude.some(value => typeof value !== 'string' || value.length > 1024)) {
      throw new Error('Codex did not confirm its shell environment policy.');
    }
    const config = { shell_environment_policy: { exclude: [...new Set([...rawExclude, 'CODEX_HOME'])] } };
    const settings = { cwd: runtime.cwd, ...(options.model && { model: options.model }), config, approvalsReviewer: 'user' };
    const claim = join(directory, key + '.start');
    const binding = join(directory, key + '.thread');
    const scope = JSON.stringify([2, options.workspaceId, options.sessionId, pathIdentity(runtime.cwd),
      runtime.runtimeIdentity, identity, configIdentity]);
    requireLive();

    if (options.privateFirstStart) {
      assertNoManagedRequirements(await client.request('configRequirements/read'));
      requireLive();
      const provider = effectiveConfig.model_provider;
      if (typeof options.model !== 'string' || !options.model || typeof provider !== 'string' || !provider) {
        throw new Error('Private Codex requires an explicit model and provider.');
      }
      const result = await client.request('thread/start', {
        ...settings, ephemeral: true, approvalPolicy: 'untrusted', sandbox: 'read-only',
        isolatedDynamicTools: true, dynamicTools: [], environments: [],
        baseInstructions: 'You are a helpful assistant.', developerInstructions: '',
      }, 60_000);
      threadId = confirmDirectPrivateThread(result, { cwd: runtime.cwd, model: options.model, provider });
      requireLive();
    } else if (options.savedId !== null) {
      const expected = options.savedId.startsWith(DIRECT_CODEX_ID_PREFIX) && options.savedId.slice(DIRECT_CODEX_ID_PREFIX.length);
      if (!expected || !UUID.test(expected) || await readOwnedFile(claim) !== scope ||
          await readOwnedFile(binding) !== JSON.stringify([scope, expected])) {
        throw new Error('The saved Windows Codex thread does not match this session and runtime.');
      }
      requireLive();
      const result = object(await client.request('thread/resume', { ...settings, threadId: expected, excludeTurns: true }, 60_000));
      if (object(result?.thread)?.id !== expected || result?.approvalsReviewer !== 'user') {
        throw new Error('Codex did not confirm the requested thread and approval reviewer.');
      }
      threadId = expected;
    } else {
      await commitNewFile(claim, scope).catch(() => { throw new Error('A previous Codex start is unresolved. Use a new session.'); });
      requireLive();
      const result = object(await client.request('thread/start', { ...settings, ephemeral: false }, 60_000));
      const returned = object(result?.thread)?.id;
      if (typeof returned !== 'string' || !UUID.test(returned) || result?.approvalsReviewer !== 'user') {
        throw new Error('Codex did not confirm a recoverable thread and approval reviewer.');
      }
      threadId = returned;
      await commitNewFile(binding, JSON.stringify([scope, threadId]));
      requireLive();
      options.onThread(DIRECT_CODEX_ID_PREFIX + threadId);
    }
    requireLive();
    mapper = new CodexTurnEventMapper(threadId);
    turnIssued = true;
    const result = object(await client.request('turn/start', {
      threadId, approvalsReviewer: 'user', input: [{ type: 'text', text: options.text, text_elements: [] }],
      ...(options.privateFirstStart && { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly', networkAccess: false } }),
    }, 60_000));
    const returnedTurn = object(result?.turn)?.id;
    if (typeof returnedTurn !== 'string' || !UUID.test(returnedTurn)) throw new Error('Codex did not return the turn identity.');
    turnId = returnedTurn;
    mapper.setTurnId(turnId);
    turnReady.resolve();
    for (const [method, raw] of early.splice(0)) onNotification(method, raw);
    await finished.promise;
    if (stop.aborted) return;
    requireLive();
    if (mapper.outcome?.status !== 'completed') throw new Error('The Windows Codex turn did not complete.');
    return mapper.usage;
  } finally {
    turnReady.resolve();
    if (interruption) await interruption;
    clearInterval(watching);
    clearTimeout(timeout);
    stop.removeEventListener('abort', interrupt);
    runtime.signal.removeEventListener('abort', authorityLost);
    spawnCancel.abort();
    const ownedClient = client;
    if (ownedClient) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        retirementUnverified = !await Promise.race([
          ownedClient.closeAndWait().then(() => true),
          new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 10_000); }),
        ]);
      } finally { clearTimeout(timer); }
      if (retirementUnverified) {
        retainUntilExit(ownedClient.exited);
        void ownedClient.exited.then(() => heldSessions.delete(key));
      }
    }
    if (!retirementUnverified) heldSessions.delete(key);
    else throw new Error('Windows Codex process retirement could not be verified.');
  }
}
