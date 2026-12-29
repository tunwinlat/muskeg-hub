/**
 * Text tool-call recovery (muskeg-hub #56).
 *
 * Some models emit their native tool-call syntax as literal text (DeepSeek's DSML) and finish with
 * stopReason "stop" and zero native tool calls. Without help the turn ends on the raw markup and the
 * call never runs. The patched `@earendil-works/pi-agent-core` (patches/…pi-agent-core@1.11.0.patch)
 * calls `recoverTextToolCalls(message, context)` on such a finalized message; this module is the
 * policy behind that hook. The patch contains no parsing; everything is here so it is unit-testable.
 *
 * Provider-agnostic parsing: an ordered list of recognizers, `dsml` only for now. Add another format
 * by appending to RECOGNIZERS. (Enablement is gated by model, see below.)
 *
 * ── Recovery rule (security-relevant; every check fails closed) ───────────────────────────────
 * Gates, in order (the hook is only called for stop + no native calls; repeated here):
 *  G1. stopReason is "stop" and the message has no native tool call.
 *  G2. The message was produced by a DeepSeek model: /deepseek/i matches `message.model` or
 *      `message.provider`. Evaluated per message, so a mid-session set_model is honoured. (The incident
 *      model id was "deepseek-v4-1-flash-…" behind a generic OpenAI-compatible connection.)
 *  G3. The last text block is at most MAX_TEXT_CHARS (64K UTF-16 chars).
 *  G4. No non-assistant, non-system message in the context (user, tool result, compaction/branch
 *      summary, custom…) mentions DSML at all: its whole JSON form is NFKC-normalised, format
 *      characters (\p{Cf}, e.g. zero-width) are stripped, and the bare word /DSML/i is refused. This also
 *      catches entity-escaped markup and instructions to emit DSML, so markup injected through a page,
 *      file or tool output cannot be echoed into execution. Fails closed.
 * Shape rules for the last text block:
 *  S1. The first DSML tag starts a line (only whitespace before it) and that line is not indented 4+
 *      columns, and the text before it has no unclosed fence-like run (``` or ~~~ anywhere on a line,
 *      including after list/quote markers; same character and at least the same length closes) and no
 *      unclosed `<!--`. Line endings may be LF or CRLF.
 *  S2. The DSML region runs to the end of the block: only whitespace after the last tag. Prose after
 *      it means the model kept talking, not calling.
 *  S3. Between a closing tag and the next DSML tag there may only be whitespace. A value never
 *      contains a DSML tag, and text that follows a close tag is never folded into a value: either
 *      case rejects the whole region (this is what blocks "close tag smuggling").
 *  S4. The region parses: no unknown DSML tag, no nameless or duplicate parameter, no stray close tag,
 *      at most MAX_TAGS tags. An unclosed value (ended by EOF or a structural tag) must not contain a
 *      blank line, so trailing prose cannot be folded into the last parameter.
 *  S5. Every invoke resolves to a tool in the REGISTERED tool set (`context.tools`); all-or-nothing.
 *      A markup with no usable tool name (observed fixture A: the invoke "name" is `_displayName`) is
 *      resolved only when exactly one registered tool accepts the arguments AND that tool is `bash`.
 *      Anything else unnamed is not recovered.
 *  S6. At most MAX_RECOVERED_CALLS (20) invokes; more drops the whole batch.
 * Prose BEFORE the block on earlier lines is allowed (models often announce the call first).
 * Residual risk: an unfenced, line-starting, trailing DSML block quoted by a DeepSeek model as an
 * example, naming a real tool, in a context free of DSML markers, still executes (through the normal
 * validation and permission path).
 *
 * Arguments are strings unless the tool schema declares the key boolean/number/integer/array/object.
 * Recovered calls get ids prefixed "recovered_" so other code (prefetch) can tell them apart.
 */
import type { AgentContext, AgentToolCall } from '@earendil-works/pi-agent-core';
// Importing the marker makes an unpatched pi-agent-core fail typecheck/bundling instead of silently
// running without the hook (see patches/@earendil-works%2Fpi-agent-core@1.11.0.patch).
import { TEXT_TOOL_CALL_RECOVERY_HOOK } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';

export const MAX_RECOVERED_CALLS = 20;
export const MAX_TEXT_CHARS = 64 * 1024;
const MAX_TAGS = 400;
const MAX_ATTR_LEN = 1000;
const MAX_QUOTED_LEN = 500;
const CRAFT_METADATA_KEYS = ['_displayName', '_intent'] as const;
const DEEPSEEK_RE = /deepseek/i;
const SHELL_TOOL_NAME = 'bash';
export const RECOVERED_TOOL_CALL_ID_PREFIX = 'recovered_';

/** Fixed rejection reasons (logged verbatim; never include model or user text). */
export const REASONS = {
  model: 'model is not enabled for text tool-call recovery',
  tooLarge: 'text block exceeds the size cap',
  injected: 'DSML mentioned in a non-assistant context message',
  unknownTool: 'tool name not in the registered tool set',
  unnamed: 'unnamed call without a unique shell-tool match',
  overCap: `more than ${MAX_RECOVERED_CALLS} calls; batch dropped`,
} as const;

// ── Types ───────────────────────────────────────────────────────────────────────────────────────

export interface RecoverableTool {
  name: string;
  parameters?: unknown;
}

export interface ParsedCall {
  /** Tool name candidates in priority order, from the markup; resolved against the registered tools. */
  nameCandidates: string[];
  /** Raw string arguments (before schema coercion). */
  args: Record<string, string>;
  /** True when the markup carried no usable tool name and the tool must be inferred from the args. */
  inferTool: boolean;
}

export type RecognizeResult =
  | { status: 'none' }
  | { status: 'rejected'; reason: string }
  | { status: 'ok'; calls: ParsedCall[] };

export interface Recognizer {
  id: string;
  recognize(text: string): RecognizeResult;
}

export interface RecoveryLogger {
  (message: string): void;
}

export interface RecoveryStats {
  /** Messages in which at least one call was recovered. */
  messagesRecovered: number;
  /** Total recovered calls. */
  callsRecovered: number;
  /** Messages where a marker was seen but nothing was recovered (rejected or unresolved). */
  rejected: number;
}

// ── Markdown context checks ─────────────────────────────────────────────────────────────────────

const WS_ONLY = /^\s*$/;
const MARKER_RE = /<\/?\|DSML\|/i;
const FULLWIDTH_PIPE = /｜/g;
const hasMarker = (s: string) => MARKER_RE.test(s.replace(FULLWIDTH_PIPE, '|'));

/** True when a tag at `index` (which starts its line) sits in markdown code or a comment. */
function insideCodeOrComment(text: string, index: number): boolean {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  // Indented code: 4+ columns (a tab counts as 4).
  const indent = text.slice(lineStart, index).replace(/\t/g, '    ');
  if (indent.length >= 4) return true;
  // Fence-like runs anywhere on earlier lines (after list/quote markers too), processed in order: a run
  // opens a fence, and a later run of the same character and at least the same length closes it.
  // Whatever is still open at the block is treated as code (fail closed). CRLF is normalised first.
  let fence: { ch: string; len: number } | null = null;
  for (const line of text.slice(0, lineStart).replace(/\r/g, '').split('\n')) {
    for (const run of line.match(/`{3,}|~{3,}/g) ?? []) {
      if (fence) {
        if (run[0] === fence.ch && run.length >= fence.len) fence = null;
      } else {
        fence = { ch: run[0]!, len: run.length };
      }
    }
  }
  if (fence) return true;
  // Unclosed HTML comment before the block hides it in rendered markdown.
  const before = text.slice(0, index);
  return before.lastIndexOf('<!--') > before.lastIndexOf('-->');
}

// ── DSML tokenizer / parser ─────────────────────────────────────────────────────────────────────

interface Tag {
  close: boolean;
  /** Lower-cased tag name: invoke | parameter | calls | function_calls | … */
  kind: string;
  attrs: string;
  start: number;
  end: number;
}

// Linear scanners only: a candidate prefix is found by a backtracking-free regex, the name by a
// bounded sticky regex, and the attributes by a hand-written loop with hard length caps.
const TAG_OPEN_RE = /<(\/?)\|DSML\|/g;
const TAG_HEAD_RE = /[ \t\r\n]{0,8}([A-Za-z_][\w-]{0,40})(?![\w-])/y;
const KNOWN_KINDS = new Set(['invoke', 'parameter', 'calls', 'function_calls']);

/** Returns null when there are more than MAX_TAGS tags. */
function tokenize(normalized: string): Tag[] | null {
  const tags: Tag[] = [];
  TAG_OPEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAG_OPEN_RE.exec(normalized)) !== null) {
    const headStart = m.index + m[0].length;
    TAG_HEAD_RE.lastIndex = headStart;
    const h = TAG_HEAD_RE.exec(normalized);
    if (!h) continue;
    const attrStart = headStart + h[0].length;
    let p = attrStart;
    let closed = false;
    while (p < normalized.length && p - attrStart <= MAX_ATTR_LEN) {
      const c = normalized[p]!;
      if (c === '>') { closed = true; break; }
      if (c === '"' || c === "'") {
        let q = p + 1;
        const limit = Math.min(normalized.length, p + 1 + MAX_QUOTED_LEN);
        while (q < limit && normalized[q] !== c) q++;
        if (q >= limit) break; // unterminated or too long
        p = q + 1;
        continue;
      }
      p++;
    }
    if (!closed) continue;
    tags.push({ close: m[1] === '/', kind: h[1]!.toLowerCase(), attrs: normalized.slice(attrStart, p), start: m.index, end: p + 1 });
    if (tags.length > MAX_TAGS) return null;
    TAG_OPEN_RE.lastIndex = p + 1;
  }
  return tags;
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|[\\s])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

function nameCandidates(name: string): string[] {
  const out: string[] = [];
  const add = (s: string) => { if (s && !out.includes(s)) out.push(s); };
  const trimmed = name.trim();
  const noSuffix = trimmed.replace(/_display$/i, '');
  add(trimmed);
  add(noSuffix);
  add(trimmed.replace(/^_+/, ''));
  add(noSuffix.replace(/^_+/, ''));
  return out;
}

const reject = (reason: string): RecognizeResult => ({ status: 'rejected', reason });

function parseDsml(original: string): RecognizeResult {
  const normalized = original.replace(FULLWIDTH_PIPE, '|'); // 1:1 in UTF-16 units, so indices carry over
  const tags = tokenize(normalized);
  if (tags === null) return reject('too many DSML tags');
  if (tags.length === 0) return { status: 'none' };

  const first = tags[0]!;
  const lineStart = original.lastIndexOf('\n', first.start - 1) + 1;
  if (!WS_ONLY.test(original.slice(lineStart, first.start))) return { status: 'none' }; // mid-line: quoted in prose
  if (insideCodeOrComment(original, first.start)) return { status: 'none' };
  if (first.close || !['invoke', 'calls', 'function_calls'].includes(first.kind)) {
    return reject('region does not start with an invoke/calls tag');
  }
  for (const t of tags) {
    if (!KNOWN_KINDS.has(t.kind)) return reject(`unknown DSML tag "${t.kind}"`);
  }

  const calls: ParsedCall[] = [];
  let current: ParsedCall | null = null;
  let invokeAttrName = '';
  let invokeBody = '';
  let expectClose = false; // an open parameter / invoke body is awaiting its close-parameter tag

  const finalize = (): string | undefined => {
    if (!current) return undefined;
    const call = current;
    const bodyName = invokeBody.trim();
    const attrIsMetadata = (CRAFT_METADATA_KEYS as readonly string[]).includes(invokeAttrName);
    const candidates: string[] = [];
    if (!attrIsMetadata) candidates.push(...nameCandidates(invokeAttrName));
    if (/^[\w.-]{1,100}$/.test(bodyName)) candidates.push(...nameCandidates(bodyName));
    call.nameCandidates = candidates;
    if (attrIsMetadata) {
      // Fixture A shape: the invoke "name" is a metadata key and the body is its value.
      if (invokeAttrName in call.args) return `duplicate argument "${invokeAttrName}"`;
      call.args[invokeAttrName] = invokeBody;
    }
    call.inferTool = attrIsMetadata;
    calls.push(call);
    current = null;
    return undefined;
  };

  for (let k = 0; k < tags.length; k++) {
    const tag = tags[k]!;
    const next = tags[k + 1];
    const isLast = k === tags.length - 1;
    const gap = original.slice(tag.end, next ? next.start : original.length);

    if (tag.kind === 'invoke' && !tag.close) {
      const err = finalize();
      if (err) return reject(err);
      if (hasMarker(gap)) return reject('malformed DSML inside an invoke body');
      current = { nameCandidates: [], args: {}, inferTool: false };
      invokeAttrName = attr(tag.attrs, 'name') ?? '';
      if (!(next && next.kind === 'parameter' && next.close) && /\n\s*\n/.test(gap.replace(/\s+$/, '').replace(/^\s+/, ''))) {
        return reject('unclosed invoke body contains a blank line');
      }
      invokeBody = gap;
      expectClose = true;
      continue;
    }

    if (tag.kind === 'parameter' && !tag.close) {
      if (!current) return reject('parameter outside an invoke');
      const key = attr(tag.attrs, 'name');
      if (!key) return reject('parameter without a name attribute');
      if (key in current.args) return reject(`duplicate argument "${key}"`);
      if (hasMarker(gap)) return reject('malformed DSML inside a parameter value');
      const closed = !!next && next.kind === 'parameter' && next.close;
      if (closed) {
        current.args[key] = gap;
      } else {
        // Unclosed value (ended by structure or EOF): trailing whitespace is padding, but a blank line
        // inside means prose follows the value, so the call cannot be trusted.
        const trimmed = gap.replace(/\s+$/, '');
        if (/\n\s*\n/.test(trimmed)) return reject('unclosed parameter value contains a blank line');
        current.args[key] = trimmed;
      }
      expectClose = true;
      continue;
    }

    // Closing / container tags: only whitespace may follow before the next tag.
    if (tag.kind === 'parameter' && tag.close) {
      if (!expectClose) return reject('unexpected close tag');
      expectClose = false;
    } else if (tag.kind === 'invoke' && tag.close) {
      const err = finalize();
      if (err) return reject(err);
      expectClose = false;
    } else {
      expectClose = false; // calls / function_calls (open or close)
    }
    if (!WS_ONLY.test(gap)) {
      if (isLast) return { status: 'none' }; // prose after the block: the model kept talking
      return reject('text between a DSML closing tag and the next tag');
    }
  }
  const err = finalize();
  if (err) return reject(err);
  if (calls.length === 0) return { status: 'none' };
  return { status: 'ok', calls };
}

export const dsmlRecognizer: Recognizer = {
  id: 'dsml',
  recognize(text) {
    if (!/DSML/i.test(text)) return { status: 'none' };
    return parseDsml(text);
  },
};

export const RECOGNIZERS: readonly Recognizer[] = [dsmlRecognizer];

// ── Tool resolution and argument coercion ───────────────────────────────────────────────────────

function schemaProperties(tool: RecoverableTool): Record<string, any> {
  const p = (tool.parameters as { properties?: Record<string, any> } | undefined)?.properties;
  return p && typeof p === 'object' ? p : {};
}

function schemaRequired(tool: RecoverableTool): string[] {
  const r = (tool.parameters as { required?: unknown } | undefined)?.required;
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : [];
}

function resolveByName(candidates: string[], tools: readonly RecoverableTool[]): RecoverableTool | undefined {
  for (const c of candidates) {
    const exact = tools.find(t => t.name === c);
    if (exact) return exact;
  }
  for (const c of candidates) {
    const ci = tools.filter(t => t.name.toLowerCase() === c.toLowerCase());
    if (ci.length === 1) return ci[0];
  }
  return undefined;
}

/**
 * Unnamed call: the single registered tool whose schema accepts every non-metadata key and whose
 * required keys are all present — and only if that tool is the shell tool.
 */
function inferShellTool(args: Record<string, string>, tools: readonly RecoverableTool[]): RecoverableTool | undefined {
  const keys = Object.keys(args).filter(k => !(CRAFT_METADATA_KEYS as readonly string[]).includes(k));
  if (keys.length === 0) return undefined;
  const matches = tools.filter(t => {
    const props = schemaProperties(t);
    return keys.every(k => k in props) && schemaRequired(t).every(r => r in args);
  });
  return matches.length === 1 && matches[0]!.name === SHELL_TOOL_NAME ? matches[0] : undefined;
}

function declaredTypes(propSchema: any): string[] {
  if (!propSchema || typeof propSchema !== 'object') return [];
  const types: string[] = [];
  const t = propSchema.type;
  if (typeof t === 'string') types.push(t);
  else if (Array.isArray(t)) types.push(...t.filter((x: unknown): x is string => typeof x === 'string'));
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(propSchema[key])) for (const sub of propSchema[key]) types.push(...declaredTypes(sub));
  }
  return types;
}

/** Coerce a raw string only when the schema declares a non-string type (and never when it also allows string). */
export function coerceArgument(raw: string, propSchema: unknown): unknown {
  const types = declaredTypes(propSchema);
  if (types.length === 0 || types.includes('string')) return raw;
  const v = raw.trim();
  if (types.includes('boolean') && (v === 'true' || v === 'false')) return v === 'true';
  if ((types.includes('number') || types.includes('integer')) && /^-?\d+(\.\d+)?$/.test(v)) {
    const n = Number(v);
    if (Number.isFinite(n) && (types.includes('number') || Number.isInteger(n))) return n;
  }
  if (types.includes('array') || types.includes('object')) {
    try {
      const parsed = JSON.parse(v);
      if (types.includes('array') && Array.isArray(parsed)) return parsed;
      if (types.includes('object') && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* keep the string; schema validation will report it */ }
  }
  return raw;
}

// ── Orchestration ───────────────────────────────────────────────────────────────────────────────

let idSeq = 0;

function lastTextBlock(message: AssistantMessage): string | undefined {
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i]!;
    if (block.type === 'text') return block.text;
    if (block.type !== 'thinking') return undefined;
  }
  return undefined;
}

/** Normalise like a reader would see it: NFKC (fullwidth letters/pipes), no invisible format characters. */
function screenable(s: string): string {
  return s.normalize('NFKC').replace(/\p{Cf}/gu, '');
}

/**
 * G4: does any non-assistant, non-system message mention DSML? The whole JSON form of each message is
 * screened (content parts, details, compaction/branch `summary`, custom messages…), so no field that
 * Pi's convertToLlm may forward to the model is missed. Anything unserialisable fails closed.
 */
function contextMentionsDsml(messages: readonly unknown[]): boolean {
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue;
    const role = (m as { role?: string }).role;
    if (role === 'assistant' || role === 'system') continue;
    let json: string;
    try {
      json = JSON.stringify(m);
    } catch {
      return true;
    }
    if (/DSML/i.test(screenable(json))) return true;
  }
  return false;
}

export interface RecoveryOutcome {
  calls: AgentToolCall[];
  recognizer?: string;
  /** Set (to one of REASONS or a parser reason) when a marker was seen but nothing was recovered. */
  rejectedReason?: string;
}

/**
 * Pure policy entry point; see the rule list in the file header. `contextMessages` is the loop
 * context (user and tool-result messages are screened for DSML markers).
 */
export function recoverTextToolCallsFromMessage(
  message: AssistantMessage,
  tools: readonly RecoverableTool[],
  contextMessages: readonly unknown[] = [],
): RecoveryOutcome {
  if (message.stopReason !== 'stop') return { calls: [] };
  if (message.content.some(c => c.type === 'toolCall')) return { calls: [] };
  const text = lastTextBlock(message);
  if (!text || !/DSML/i.test(text)) return { calls: [] };

  if (!DEEPSEEK_RE.test(`${message.model ?? ''} ${message.provider ?? ''}`)) {
    return { calls: [], rejectedReason: REASONS.model };
  }
  if (text.length > MAX_TEXT_CHARS) return { calls: [], rejectedReason: REASONS.tooLarge };
  if (contextMentionsDsml(contextMessages)) return { calls: [], rejectedReason: REASONS.injected };

  for (const recognizer of RECOGNIZERS) {
    const result = recognizer.recognize(text);
    if (result.status === 'none') continue;
    if (result.status === 'rejected') return { calls: [], recognizer: recognizer.id, rejectedReason: result.reason };
    if (result.calls.length > MAX_RECOVERED_CALLS) {
      return { calls: [], recognizer: recognizer.id, rejectedReason: REASONS.overCap };
    }
    const out: AgentToolCall[] = [];
    for (const parsed of result.calls) {
      let tool = resolveByName(parsed.nameCandidates, tools);
      if (!tool) {
        if (!parsed.inferTool) return { calls: [], recognizer: recognizer.id, rejectedReason: REASONS.unknownTool };
        tool = inferShellTool(parsed.args, tools);
        if (!tool) return { calls: [], recognizer: recognizer.id, rejectedReason: REASONS.unnamed };
      }
      const props = schemaProperties(tool);
      const args: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed.args)) args[k] = coerceArgument(v, props[k]);
      out.push({
        type: 'toolCall',
        id: `${RECOVERED_TOOL_CALL_ID_PREFIX}${recognizer.id}_${(++idSeq).toString(36)}`,
        name: tool.name,
        arguments: args as AgentToolCall['arguments'],
      });
    }
    return { calls: out, recognizer: recognizer.id };
  }
  return { calls: [] };
}

export function isRecoveredToolCallId(id: string | undefined): boolean {
  return typeof id === 'string' && id.startsWith(RECOVERED_TOOL_CALL_ID_PREFIX);
}

/**
 * Tool calls eligible for speculative prefetch. Prefetch fires before the permission check, so calls
 * reconstructed from text are never prefetched.
 */
export function selectPrefetchableToolCalls<T extends { type: string; id?: string; name?: string }>(
  content: readonly T[],
  isPrefetchable: (toolName: string) => boolean,
): T[] {
  return content.filter(c => c.type === 'toolCall' && !!c.name && isPrefetchable(c.name) && !isRecoveredToolCallId(c.id));
}

const stats: RecoveryStats = { messagesRecovered: 0, callsRecovered: 0, rejected: 0 };

/** Process-wide counters (one pi-agent-server process per session). */
export function getTextToolCallRecoveryStats(): Readonly<RecoveryStats> {
  return { ...stats };
}

export function resetTextToolCallRecoveryStats(): void {
  stats.messagesRecovered = 0;
  stats.callsRecovered = 0;
  stats.rejected = 0;
}

/**
 * Build the `recoverTextToolCalls` hook for the Agent / loop config. Logs one line per recovery or
 * rejection (names, counts and fixed reasons only, never arguments or text) and keeps the counters.
 */
export function createTextToolCallRecoverer(log: RecoveryLogger) {
  return (message: AssistantMessage, context: AgentContext): AgentToolCall[] => {
    const tools = (context.tools ?? []) as readonly RecoverableTool[];
    const outcome = recoverTextToolCallsFromMessage(message, tools, context.messages ?? []);
    if (outcome.calls.length > 0) {
      stats.messagesRecovered++;
      stats.callsRecovered += outcome.calls.length;
      log(
        `Text tool-call recovery: recognizer=${outcome.recognizer} recovered=${outcome.calls.length} ` +
        `tools=${outcome.calls.map(c => c.name).join(',')} totalMessages=${stats.messagesRecovered} totalCalls=${stats.callsRecovered}`,
      );
    } else if (outcome.rejectedReason) {
      stats.rejected++;
      log(`Text tool-call recovery: not recovered (${outcome.rejectedReason}) totalRejected=${stats.rejected}`);
    }
    return outcome.calls;
  };
}

/** Wire the hook onto a Pi SDK session's agent (same way the SDK installs beforeToolCall). */
export function installTextToolCallRecovery(
  agent: { recoverTextToolCalls?: (message: AssistantMessage, context: AgentContext) => AgentToolCall[] },
  log: RecoveryLogger,
): void {
  agent.recoverTextToolCalls = createTextToolCallRecoverer(log);
  log(`Text tool-call recovery enabled (pi-agent-core patch marker v${TEXT_TOOL_CALL_RECOVERY_HOOK}; DeepSeek models only)`);
}
