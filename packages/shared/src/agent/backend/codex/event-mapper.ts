import type { AgentEvent, AgentEventUsage } from '@craft-agent/core/types';

/**
 * Pure projection of Codex app-server notifications (one root turn) onto Craft AgentEvents.
 * Tool cards use Craft's canonical tool names (Bash, Edit, Write, WebSearch) so the existing
 * renderers, diff views and file-change tracking work unchanged.
 */

import { MUSKEG_MCP_SERVER_NAME } from './bridge-names.ts';

type Json = Record<string, unknown>;

/** Generic dispatcher for Craft tools that were not registered when the thread started. */
export const CRAFT_CALL_TOOL = 'craft_call_tool';

/** Legacy: old Codex threads offered Craft's `mcp__x__y` as `craft__x__y`; map those calls back. */
export function fromCodexToolName(codexName: string): string {
  return codexName.startsWith('craft__') ? `mcp__${codexName.slice('craft__'.length)}` : codexName;
}

const MAX_OUTPUT_CHARS = 200_000;
const MAX_CHILD_TURNS = 128;

function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

/** `/usr/bin/zsh -lc 'printf hi > x'` → `printf hi > x`. */
export function displayCommand(item: Json): string {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  const single = actions.length === 1 ? str(object(actions[0])?.command) : undefined;
  if (single) return single;
  const raw = str(item.command) ?? '';
  const wrapped = raw.match(/^\S*\b(?:ba|z|da)?sh\s+-l?c\s+'([\s\S]*)'$/);
  return wrapped ? wrapped[1]!.replace(/'\\''/g, "'") : raw;
}

/** Split a unified diff into replacement blocks (old/new text per hunk). */
export function diffToEdits(diff: string): Array<{ oldText: string; newText: string }> {
  const edits: Array<{ oldText: string; newText: string }> = [];
  let current: { old: string[]; next: string[] } | undefined;
  const flush = () => {
    if (current && (current.old.length || current.next.length)) {
      edits.push({ oldText: current.old.join('\n'), newText: current.next.join('\n') });
    }
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) { flush(); current = { old: [], next: [] }; continue; }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff ') || line.startsWith('index ')) continue;
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    if (!current) current = { old: [], next: [] };
    if (line.startsWith('-')) current.old.push(line.slice(1));
    else if (line.startsWith('+')) current.next.push(line.slice(1));
    else if (line.startsWith(' ')) { current.old.push(line.slice(1)); current.next.push(line.slice(1)); }
  }
  flush();
  return edits;
}

interface FileChangeCard {
  toolUseId: string;
  toolName: 'Edit' | 'Write';
  input: Record<string, unknown>;
  displayName: string;
}

export function fileChangeCards(item: Json): FileChangeCard[] {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  return changes.flatMap((raw, index): FileChangeCard[] => {
    const change = object(raw);
    const path = str(change?.path);
    if (!change || !path) return [];
    const kind = str(object(change.kind)?.type) ?? str(change.kind) ?? 'update';
    const diff = str(change.diff) ?? '';
    const toolUseId = changes.length === 1 ? String(item.id) : `${String(item.id)}#${index}`;
    if (kind === 'add') {
      return [{ toolUseId, toolName: 'Write', displayName: 'Write File', input: { file_path: path, content: diff } }];
    }
    if (kind === 'delete') {
      return [{ toolUseId, toolName: 'Write', displayName: 'Delete File', input: { file_path: path, content: '', deleted: true } }];
    }
    const edits = diffToEdits(diff);
    const movePath = str(object(change.kind)?.move_path) ?? str(object(change.kind)?.movePath);
    return [{
      toolUseId, toolName: 'Edit', displayName: movePath ? 'Move File' : 'Edit File',
      input: {
        file_path: path,
        ...(movePath && { move_path: movePath }),
        edits,
        old_string: edits[0]?.oldText ?? '',
        new_string: edits[0]?.newText ?? '',
      },
    }];
  });
}

function dynamicToolTarget(item: Json): { toolName: string; input: Record<string, unknown> } {
  const tool = str(item.tool) ?? 'tool';
  const args = object(item.arguments) ?? {};
  if (tool === CRAFT_CALL_TOOL && typeof args.tool === 'string') {
    return { toolName: fromCodexToolName(args.tool), input: object(args.arguments) ?? {} };
  }
  const namespace = str(item.namespace);
  return { toolName: fromCodexToolName(namespace ? `${namespace}__${tool}` : tool), input: args };
}

/**
 * Codex `mcpToolCall` item → Muskeg Hub tool name. Only the `muskeg` bridge server carries Muskeg Hub's
 * own tools (`session__x` → `mcp__session__x`). Any other server, including one named `craft` (the
 * bridge's name before the rename, or a user-configured server), is a plain MCP server: `mcp__<server>__<tool>`,
 * never aliased onto a Muskeg Hub tool name.
 */
export function mcpCallToolName(item: Json): string {
  const server = str(item.server) ?? 'codex';
  const tool = str(item.tool) ?? 'tool';
  if (server === MUSKEG_MCP_SERVER_NAME) return tool.startsWith('mcp__') ? tool : `mcp__${tool}`;
  return `mcp__${server}__${tool}`;
}

function contentText(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return items.map(entry => {
    const item = object(entry);
    if (item?.type === 'inputText' || item?.type === 'text') return str(item.text) ?? '';
    if (item?.type === 'inputImage') return '[image]';
    return '';
  }).filter(Boolean).join('\n');
}

function toolMetadata(input: Record<string, unknown>): { intent?: string; displayName?: string } {
  return { intent: str(input._intent), displayName: str(input._displayName) };
}

function withoutMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const { _intent: _i, _displayName: _d, ...rest } = input;
  return rest;
}

export interface CodexTokenTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export function tokenTotals(value: unknown): CodexTokenTotals | undefined {
  const total = object(value);
  if (!total) return undefined;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(total.inputTokens),
    outputTokens: num(total.outputTokens),
    cachedInputTokens: num(total.cachedInputTokens),
  };
}

export type CodexTurnOutcome =
  | { status: 'completed' }
  | { status: 'interrupted' }
  | { status: 'failed'; message: string };

/** Craft's sub-agent card (grouped like Claude's Task/Agent tool). */
export const SUBAGENT_TOOL_NAME = 'Agent';

interface SubAgentCard {
  toolUseId: string;
  /** Card of the thread that spawned this one (nested sub-agents). */
  parentToolUseId?: string;
  lastMessage?: string;
  finished: boolean;
}

/** `/root/echo_check` → `Echo check`. */
function agentLabel(path: string | undefined, fallback: string): string {
  const last = path?.split('/').filter(Boolean).pop();
  if (!last || last === 'root') return fallback;
  const words = last.replace(/[_-]+/g, ' ').trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : fallback;
}

/**
 * Stateful mapper for one root turn. Root-thread items become top-level Craft events; items of
 * Codex sub-agent threads are nested under an `Agent` card (parentToolUseId), like Claude's
 * in-session subagents.
 */
export class CodexTurnEventMapper {
  private readonly finalItems = new Set<string>();
  private readonly commandOutput = new Map<string, string>();
  /** toolUseId → parentToolUseId (undefined for root tools). */
  private readonly startedTools = new Map<string, string | undefined>();
  /** child thread ID → its Agent card. */
  private readonly agents = new Map<string, SubAgentCard>();
  /** Agent card by its toolUseId (closeOpenTools looks cards up per open tool). */
  private readonly agentByToolUse = new Map<string, SubAgentCard>();
  /**
   * Sub-agent threads this turn engaged without a card (e.g. spawned in an earlier turn and re-engaged
   * with `interacted` / sendInput / followupTask / resumeAgent): owned for approvals, not shown.
   */
  private readonly linkedThreads = new Set<string>();
  private startTotals?: CodexTokenTotals;
  private lastTotals?: CodexTokenTotals;
  private lastInput = 0;
  private contextWindow?: number;
  outcome?: CodexTurnOutcome;

  constructor(private readonly threadId: string, private turnId?: string) {}

  setTurnId(turnId: string): void { this.turnId = turnId; }

  /** Craft messages carry the Codex turn ID: branching forks the thread at it. */
  private craftTurnId(): string { return this.turnId ?? ''; }

  /** Seed with the thread's totals before this turn so usage is reported per turn. */
  setStartTotals(totals: CodexTokenTotals | undefined): void { this.startTotals = totals; }

  get usage(): AgentEventUsage | undefined {
    if (!this.lastTotals) return undefined;
    const start = this.startTotals ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    return {
      inputTokens: this.lastInput,
      outputTokens: Math.max(0, this.lastTotals.outputTokens - start.outputTokens),
      cacheReadTokens: Math.max(0, this.lastTotals.cachedInputTokens - start.cachedInputTokens),
      contextWindow: this.contextWindow,
    };
  }

  get totals(): CodexTokenTotals | undefined { return this.lastTotals; }

  /** Whether a thread belongs to this turn (root or one of its sub-agents). */
  ownsThread(threadId: unknown): boolean {
    return threadId === this.threadId
      || (typeof threadId === 'string' && (this.agents.has(threadId) || this.linkedThreads.has(threadId)));
  }

  /** Record the sub-agent threads an item engages (any collab call's receivers, an `interacted` activity). */
  private linkThreads(item: Json): void {
    const ids = item.type === 'subAgentActivity'
      ? (item.kind === 'started' || item.kind === 'interacted' ? [item.agentThreadId] : [])
      : item.type === 'collabAgentToolCall' && Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
    for (const id of ids) {
      if (typeof id !== 'string' || id === this.threadId || this.agents.has(id) || this.linkedThreads.size >= MAX_CHILD_TURNS) continue;
      this.linkedThreads.add(id);
    }
  }

  map(method: string, raw: unknown): AgentEvent[] {
    const params = object(raw);
    if (!params) return [];
    const threadId = params.threadId;
    const item = object(params.item);
    const root = threadId === this.threadId;
    const agent = typeof threadId === 'string' ? this.agents.get(threadId) : undefined;
    if (!root && !agent) {
      // A linked sub-agent thread (no card): only follow the threads it engages in turn.
      if (typeof threadId === 'string' && this.linkedThreads.has(threadId) && item
        && (method === 'item/started' || method === 'item/completed')) this.linkThreads(item);
      return [];
    }

    if (root && method === 'thread/tokenUsage/updated') {
      const usage = object(params.tokenUsage);
      const totals = tokenTotals(usage?.total);
      if (!totals) return [];
      this.lastTotals = totals;
      const last = tokenTotals(usage?.last);
      if (last) this.lastInput = last.inputTokens;
      if (typeof usage?.modelContextWindow === 'number') this.contextWindow = usage.modelContextWindow;
      return [{ type: 'usage_update', usage: { inputTokens: this.lastInput, contextWindow: this.contextWindow } }];
    }

    // Root items must belong to this turn; sub-agent threads run their own turns. turn/started and
    // turn/completed carry the turn as `turn: { id }`, not `turnId` (a late one from a previous turn
    // must not end this one).
    if (root && this.turnId) {
      const eventTurnId = params.turnId !== undefined ? params.turnId : object(params.turn)?.id;
      if (eventTurnId !== undefined && eventTurnId !== this.turnId) return [];
    }
    const parent = agent?.toolUseId;

    switch (method) {
      case 'item/agentMessage/delta': {
        if (!root) return [];
        const itemId = str(params.itemId);
        const delta = str(params.delta);
        if (!itemId || !delta || !this.finalItems.has(itemId)) return [];
        return [{ type: 'text_delta', text: delta, turnId: this.craftTurnId() }];
      }
      case 'item/commandExecution/outputDelta': {
        const itemId = str(params.itemId);
        const delta = str(params.delta);
        if (itemId && delta) {
          const previous = this.commandOutput.get(itemId) ?? '';
          if (previous.length < MAX_OUTPUT_CHARS) this.commandOutput.set(itemId, previous + delta);
        }
        return [];
      }
      case 'item/started':
      case 'item/completed':
        if (!item) return [];
        if (item.type === 'subAgentActivity' || item.type === 'collabAgentToolCall') {
          const events = this.subAgentItem(method, item, parent);
          this.linkThreads(item);
          return events;
        }
        if (!root) {
          // A sub-agent's answer is its card's result, not a root reply.
          if (item.type === 'agentMessage') {
            if (method === 'item/completed' && agent && typeof item.text === 'string' && item.text) agent.lastMessage = item.text;
            return [];
          }
          if (item.type === 'reasoning' || item.type === 'plan' || item.type === 'contextCompaction' || item.type === 'userMessage') return [];
        }
        return method === 'item/started' ? this.itemStarted(item, parent) : this.itemCompleted(item);
      case 'error': {
        if (!root) return [];
        const error = object(params.error);
        const message = str(error?.message) ?? 'Codex reported an error.';
        if (params.willRetry === true) return [{ type: 'retry', phase: 'backoff', message }];
        return [];
      }
      case 'turn/completed': {
        if (!root) return [];
        const turn = object(params.turn);
        const status = str(turn?.status);
        if (status === 'completed') this.outcome = { status: 'completed' };
        else if (status === 'interrupted') this.outcome = { status: 'interrupted' };
        else this.outcome = { status: 'failed', message: str(object(turn?.error)?.message) ?? 'Codex turn failed.' };
        return [];
      }
      default:
        return [];
    }
  }

  private startAgent(childId: string, parent: string | undefined, input: Record<string, unknown>): AgentEvent[] {
    if (childId === this.threadId || this.agents.has(childId) || this.agents.size >= MAX_CHILD_TURNS) return [];
    const card: SubAgentCard = { toolUseId: `codex-agent:${childId}`, parentToolUseId: parent, finished: false };
    this.agents.set(childId, card);
    this.agentByToolUse.set(card.toolUseId, card);
    this.startedTools.set(card.toolUseId, parent);
    return [{
      type: 'tool_start', toolName: SUBAGENT_TOOL_NAME, toolUseId: card.toolUseId, turnId: this.craftTurnId(),
      ...(parent && { parentToolUseId: parent }),
      input, displayName: 'Sub-agent', intent: String(input.description ?? 'Delegated work'),
    }];
  }

  private finishAgent(childId: string, status: string, message?: string): AgentEvent[] {
    const card = this.agents.get(childId);
    if (!card || card.finished) return [];
    const isError = status !== 'completed';
    const summary = (message ?? card.lastMessage ?? '').trim().slice(0, MAX_OUTPUT_CHARS);
    const label = status === 'completed' ? '' : status === 'interrupted' ? 'Interrupted' : status === 'errored' ? 'Failed' : 'Stopped';
    card.finished = true;
    return this.toolResult(card.toolUseId, SUBAGENT_TOOL_NAME,
      summary ? (label ? `${label}: ${summary}` : summary) : (label || 'Completed'), isError);
  }

  private subAgentItem(method: string, item: Json, parent: string | undefined): AgentEvent[] {
    if (item.type === 'subAgentActivity') {
      const childId = str(item.agentThreadId);
      if (!childId) return [];
      if (item.kind === 'started') {
        if (this.agents.has(childId)) return [];
        const label = agentLabel(str(item.agentPath), 'Codex sub-agent');
        return this.startAgent(childId, parent, {
          description: label, subagent_type: 'Codex',
          ...(str(item.model) && { model: str(item.model) }),
          ...(str(item.agentPath) && { agent_path: str(item.agentPath) }),
        });
      }
      if (method !== 'item/completed') return [];
      if (item.kind === 'completed') return this.finishAgent(childId, 'completed');
      if (item.kind === 'interrupted') return this.finishAgent(childId, 'interrupted');
      return [];
    }
    // collabAgentToolCall: spawn (older protocol) creates cards; any call may report final states.
    const events: AgentEvent[] = [];
    if (item.tool === 'spawnAgent' && Array.isArray(item.receiverThreadIds)) {
      const prompt = str(item.prompt);
      for (const childId of item.receiverThreadIds) {
        if (typeof childId !== 'string' || this.agents.has(childId)) continue;
        events.push(...this.startAgent(childId, parent, {
          description: prompt ? prompt.split('\n')[0]!.slice(0, 80) : 'Codex sub-agent',
          subagent_type: 'Codex', ...(prompt && { prompt }), ...(str(item.model) && { model: str(item.model) }),
        }));
      }
    }
    if (method === 'item/completed') {
      for (const [childId, raw] of Object.entries(object(item.agentsStates) ?? {})) {
        const state = object(raw);
        const status = str(state?.status);
        if (status && ['completed', 'interrupted', 'errored', 'shutdown', 'notFound'].includes(status)) {
          events.push(...this.finishAgent(childId, status, str(state?.message)));
        }
      }
    }
    return events;
  }

  private itemStarted(item: Json, parent: string | undefined): AgentEvent[] {
    const itemId = str(item.id);
    if (!itemId) return [];
    const base = { turnId: this.craftTurnId(), ...(parent && { parentToolUseId: parent }) };
    const open = (toolUseId: string) => { this.startedTools.set(toolUseId, parent); };
    switch (item.type) {
      case 'agentMessage':
        if (item.phase === 'final_answer' || item.phase === undefined || item.phase === null) this.finalItems.add(itemId);
        return [];
      case 'commandExecution':
        open(itemId);
        return [{
          type: 'tool_start', toolName: 'Bash', toolUseId: itemId, ...base,
          input: { command: displayCommand(item), ...(str(item.cwd) && { cwd: str(item.cwd) }) },
          displayName: 'Run Command',
        }];
      case 'fileChange':
        return fileChangeCards(item).map(card => {
          open(card.toolUseId);
          return { type: 'tool_start' as const, toolName: card.toolName, toolUseId: card.toolUseId, input: card.input, displayName: card.displayName, ...base };
        });
      case 'dynamicToolCall':
      case 'mcpToolCall': {
        const target = item.type === 'dynamicToolCall'
          ? dynamicToolTarget(item)
          : { toolName: mcpCallToolName(item), input: object(item.arguments) ?? {} };
        open(itemId);
        return [{ type: 'tool_start', toolName: target.toolName, toolUseId: itemId, input: withoutMetadata(target.input), ...toolMetadata(target.input), ...base }];
      }
      case 'webSearch':
        open(itemId);
        return [{ type: 'tool_start', toolName: 'WebSearch', toolUseId: itemId, input: { query: str(item.query) ?? '' }, displayName: 'Web Search', ...base }];
      case 'imageView':
        open(itemId);
        return [{ type: 'tool_start', toolName: 'Read', toolUseId: itemId, input: { file_path: str(item.path) ?? '' }, displayName: 'View Image', ...base }];
      default:
        return [];
    }
  }

  private itemCompleted(item: Json): AgentEvent[] {
    const itemId = str(item.id);
    if (!itemId) return [];
    switch (item.type) {
      case 'agentMessage': {
        const text = str(item.text) ?? '';
        if (!text) return [];
        if (this.finalItems.has(itemId)) return [{ type: 'text_complete', text, turnId: this.craftTurnId() }];
        return [{ type: 'text_complete', text, isIntermediate: true, turnId: this.craftTurnId() }];
      }
      case 'reasoning': {
        const summary = (Array.isArray(item.summary) ? item.summary : []).filter((s): s is string => typeof s === 'string' && !!s.trim());
        return summary.length ? [{ type: 'text_complete', text: summary.join('\n\n'), isIntermediate: true, turnId: this.craftTurnId() }] : [];
      }
      case 'plan': {
        const text = str(item.text);
        return text ? [{ type: 'text_complete', text, isIntermediate: true, turnId: this.craftTurnId() }] : [];
      }
      case 'contextCompaction':
        return [{ type: 'info', message: 'Codex compacted the conversation context.', compactionTrigger: 'auto' }];
      case 'commandExecution': {
        const output = (str(item.aggregatedOutput) ?? this.commandOutput.get(itemId) ?? '').slice(0, MAX_OUTPUT_CHARS);
        this.commandOutput.delete(itemId);
        const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined;
        const status = str(item.status);
        const declined = status === 'declined';
        const isError = declined || status === 'failed' || (exitCode !== undefined && exitCode !== 0);
        const result = declined ? 'Command was declined.'
          : output || (exitCode !== undefined ? `(exit code ${exitCode})` : '(no output)');
        return this.toolResult(itemId, 'Bash', isError && exitCode !== undefined && !declined ? `${result}\n\nExit code: ${exitCode}` : result, isError);
      }
      case 'fileChange': {
        const status = str(item.status);
        const isError = status === 'failed' || status === 'declined';
        const result = status === 'declined' ? 'Change was declined.' : status === 'failed' ? 'Change failed to apply.' : 'Change applied.';
        return fileChangeCards(item).flatMap(card => this.toolResult(card.toolUseId, card.toolName, result, isError));
      }
      case 'dynamicToolCall': {
        const target = dynamicToolTarget(item);
        const text = contentText(item.contentItems) || (item.success === false ? 'Tool call failed.' : '(no output)');
        return this.toolResult(itemId, target.toolName, text, item.success === false);
      }
      case 'mcpToolCall': {
        const result = object(item.result);
        const error = object(item.error);
        const text = error ? (str(error.message) ?? 'MCP tool failed.') : (contentText(result?.content) || JSON.stringify(result ?? {}));
        return this.toolResult(itemId, mcpCallToolName(item), text, !!error);
      }
      case 'webSearch':
        return this.toolResult(itemId, 'WebSearch', `Searched: ${str(item.query) ?? ''}`, false);
      case 'imageView':
        return this.toolResult(itemId, 'Read', 'Viewed image.', false);
      default:
        return [];
    }
  }

  private toolResult(toolUseId: string, toolName: string, result: string, isError: boolean): AgentEvent[] {
    if (!this.startedTools.has(toolUseId)) return [];
    const parent = this.startedTools.get(toolUseId);
    this.startedTools.delete(toolUseId);
    return [{ type: 'tool_result', toolUseId, toolName, result, isError, turnId: this.craftTurnId(), ...(parent && { parentToolUseId: parent }) }];
  }

  /** Close any cards left open (turn end, interrupt, transport loss): children before their agents. */
  closeOpenTools(reason: string): AgentEvent[] {
    const order = [...this.startedTools.keys()].sort((a, b) => Number(this.agentByToolUse.has(a)) - Number(this.agentByToolUse.has(b)));
    const events: AgentEvent[] = [];
    for (const toolUseId of order) {
      const card = this.agentByToolUse.get(toolUseId);
      if (card && !card.finished && card.lastMessage) {
        card.finished = true;
        events.push(...this.toolResult(toolUseId, SUBAGENT_TOOL_NAME, card.lastMessage, false));
      } else {
        events.push(...this.toolResult(toolUseId, card ? SUBAGENT_TOOL_NAME : '', reason, true));
      }
    }
    // The turn is over: output of commands that never completed is dropped with it.
    this.commandOutput.clear();
    return events;
  }
}
