import type { AgentEvent } from '@craft-agent/core/types';
import type { FileAttachment } from '../../utils/files.ts';
import type { LLMQueryRequest, LLMQueryResult } from '../llm-tool.ts';
import type { PermissionMode } from '../mode-manager.ts';
import { BaseAgent } from '../base-agent.ts';
import { EventQueue } from './event-queue.ts';
import type { AbortReason, BackendConfig, ChatOptions } from './types.ts';
import { nativeTurn } from './native/service.ts';
import type { NativeProvider, NativeWorkspaceAuthority } from './native/types.ts';
import { WindowsVendorResumeUnavailable } from './native/windows-direct.ts';

/** Host-managed provider. IDs are namespaced because the session header is shared by backends. */
export class NativeAgent extends BaseAgent {
  protected backendName: string;
  private controller: AbortController | null = null;
  private nativeSessionId?: string;
  private closed = false;
  private pending = new Map<string, (allowed: boolean) => void>();

  constructor(config: BackendConfig, private readonly nativeProvider: NativeProvider, private readonly turn = nativeTurn) {
    super(config, '');
    this.backendName = nativeProvider;
    this._supportsBranching = false;
    const stored = config.session?.sdkSessionId;
    const prefix = `${nativeProvider}:`;
    if (stored?.startsWith(prefix)) this.nativeSessionId = stored.slice(prefix.length) || undefined;
  }

  override async *chat(message: string, attachments?: FileAttachment[], options?: ChatOptions): AsyncGenerator<AgentEvent> {
    if (options?.windowsDirectSelected) {
      // Direct provider input deliberately skips BaseAgent's branch, transfer,
      // skill file and session context injection.
      const controller = new AbortController();
      if (process.platform !== 'win32' || this.closed || this.controller || this.getPermissionMode() !== 'allow-all' || !this.config.getNativeTurnAuthority) {
        yield { type: 'error', message: 'Direct Windows provider authority is unavailable.' };
        yield { type: 'complete' };
        return;
      }
      this.controller = controller;
      try {
        const privateFolders = await this.config.getPrivateToolFolders?.() ?? [];
        controller.signal.throwIfAborted();
        const authority = this.config.getNativeTurnAuthority(controller.signal, privateFolders);
        if (authority?.windowsDirect && !authority.signal.aborted && !authority.windowsDirect.signal.aborted && authority.isCurrent() && authority.windowsDirect.isCurrent()) {
          if (options?.isRetry || this.config.session?.branchFromMessageId) {
            yield { type: 'error', message: 'Direct Windows providers require a new authorized turn.' };
            yield { type: 'complete' };
            return;
          }
          yield* this.chatVendor(message, attachments, { controller, privateFolders, authority });
          return;
        }
        yield { type: 'error', message: 'Direct Windows provider authority is unavailable.' };
        yield { type: 'complete' };
        return;
      } catch {
        yield { type: 'error', message: 'Direct Windows provider authority is unavailable.' };
        yield { type: 'complete' };
        return;
      } finally { controller.abort(); if (this.controller === controller) this.controller = null; }
    }
    yield* super.chat(message, attachments, options);
  }

  protected async *chatImpl(message: string, attachments?: FileAttachment[]): AsyncGenerator<AgentEvent> {
    yield* this.chatVendor(message, attachments);
  }

  private async *chatVendor(message: string, attachments?: FileAttachment[], direct?: {
    controller: AbortController;
    privateFolders: readonly string[];
    authority: NativeWorkspaceAuthority;
  }): AsyncGenerator<AgentEvent> {
    if (this.closed || (this.controller && this.controller !== direct?.controller) || this.getPermissionMode() !== 'allow-all' || attachments?.length) {
      yield { type: 'error', message: 'Native agent requires Execute mode and does not support attachments.' };
      yield { type: 'complete' };
      return;
    }
    const controller = direct?.controller ?? new AbortController();
    this.controller = controller;
    const directGrant = direct?.authority.windowsDirect;
    const directIdentity = directGrant?.approvalIdentity;
    const directSignal = directGrant?.signal;
    const authoritySignal = direct?.authority.signal;
    const live = () => {
      try { return !controller.signal.aborted && this.getPermissionMode() === 'allow-all' && (!direct ||
        (!!directGrant && direct.authority.windowsDirect === directGrant && direct.authority.signal === authoritySignal &&
         directGrant.signal === directSignal && directGrant.approvalIdentity === directIdentity &&
         !authoritySignal?.aborted && !directSignal?.aborted && direct.authority.isCurrent() && directGrant.isCurrent())); }
      catch { return false; }
    };
    const revoke = () => controller.abort();
    authoritySignal?.addEventListener('abort', revoke, { once: true });
    directSignal?.addEventListener('abort', revoke, { once: true });
    const queue = new EventQueue();
    const launch = async () => {
      const privateFolders = direct?.privateFolders ?? await this.config.getPrivateToolFolders?.();
      controller.signal.throwIfAborted();
      if (!live()) throw new Error('Direct authority expired');
      const authority = direct?.authority ?? (process.platform === 'win32'
        ? this.config.getNativeTurnAuthority?.(controller.signal, privateFolders ?? []) : undefined);
      if (!direct && authority?.windowsDirect) throw new Error('Direct Windows provider requires raw user input');
      return this.turn(this.nativeProvider, {
        privateFolders,
        authority,
        cwd: this.workingDirectory, model: this._model, prompt: message,
        sessionId: this.nativeSessionId, signal: controller.signal, permissionMode: 'allow-all',
        approve: async (tool, input) => {
          const prompt = this.onPermissionRequest;
          if (!prompt || !live() || this.pending.size > 0 || !tool || !Object.keys(input).length) return false;
          const details = JSON.stringify(input);
          if (details.length > 4096) return false;
          const requestId = crypto.randomUUID();
          return new Promise<boolean>(resolve => {
            const deny = () => finish(false);
            const finish = (allowed: boolean) => {
              this.pending.delete(requestId);
              controller.signal.removeEventListener('abort', deny);
              resolve(allowed && live());
            };
            controller.signal.addEventListener('abort', deny, { once: true });
            this.pending.set(requestId, finish);
            try {
              prompt({ requestId, toolName: tool, description: details, canRemember: false });
            } catch { deny(); }
          });
        },
        onSession: id => {
          if (!id || !live()) return;
          this.nativeSessionId = id;
          this.config.onSdkSessionIdUpdate?.(`${this.nativeProvider}:${id}`);
        },
        onEvent: event => { if (live()) queue.enqueue(event); },
      });
    };
    void launch().catch(error => {
      if (!controller.signal.aborted) queue.enqueue({ type: 'error', message:
        error instanceof WindowsVendorResumeUnavailable ? error.message : 'Native agent failed. Check host setup and sign-in.' });
    }).finally(() => {
      queue.enqueue({ type: 'complete' });
      queue.complete();
    });
    try {
      for await (const event of queue.drain()) {
        if (event.type === 'complete' || event.type === 'error' || live()) yield event;
      }
    } finally {
      controller.abort();
      authoritySignal?.removeEventListener('abort', revoke);
      directSignal?.removeEventListener('abort', revoke);
      if (this.controller === controller) this.controller = null;
    }
  }

  setPermissionMode(mode: PermissionMode): void {
    if (mode !== 'allow-all') this.controller?.abort();
    super.setPermissionMode(mode);
  }
  cyclePermissionMode(): PermissionMode {
    this.controller?.abort();
    return super.cyclePermissionMode();
  }
  async abort(): Promise<void> { this.controller?.abort(); }
  forceAbort(_reason: AbortReason): void { this.controller?.abort(); }
  isProcessing(): boolean { return this.controller !== null; }
  override setSessionId(id: string | null): void {
    this.controller?.abort();
    const prefix = this.nativeProvider + ':';
    this.nativeSessionId = id?.startsWith(prefix) ? id.slice(prefix.length) || undefined : undefined;
  }
  override clearHistory(): void {
    this.setSessionId(null);
    this.config.onSdkSessionIdCleared?.();
    super.clearHistory();
  }
  override setWorkspace(workspace: BackendConfig['workspace']): void {
    this.setSessionId(null);
    super.setWorkspace(workspace);
  }
  override getSessionId(): string | null { return this.nativeSessionId ? `${this.nativeProvider}:${this.nativeSessionId}` : null; }
  respondToPermission(requestId: string, allowed: boolean, alwaysAllow = false): void {
    this.pending.get(requestId)?.(allowed && !alwaysAllow);
  }
  async runMiniCompletion(): Promise<null> { return null; }
  async queryLlm(_request: LLMQueryRequest): Promise<LLMQueryResult> { throw new Error('Native agent does not support utility queries'); }
  destroy(): void { this.closed = true; this.controller?.abort(); super.destroy(); }
}
