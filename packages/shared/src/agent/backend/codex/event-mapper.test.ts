import { expect, test } from 'bun:test';
import { CodexTurnEventMapper, diffToEdits, displayCommand, fileChangeCards, mcpCallToolName } from './event-mapper.ts';
import { buildCodexEnv, toNativeCodexModel } from './session-client.ts';
import { isParentTaskTool } from '../../../utils/toolNames.ts';

const T = '01a263b5-a144-7103-af44-1830a1c1b3e8';
const TURN = 'turn-1';

test('unwraps Codex shell wrappers for display', () => {
  expect(displayCommand({ command: "/usr/bin/zsh -lc 'printf hi > note.txt'", commandActions: [{ type: 'unknown', command: 'printf hi > note.txt' }] }))
    .toBe('printf hi > note.txt');
  expect(displayCommand({ command: "/bin/bash -lc 'echo '\\''x'\\'''", commandActions: [] })).toBe("echo 'x'");
  expect(displayCommand({ command: 'git status', commandActions: [{}, {}] })).toBe('git status');
});

test('splits unified diffs into edit blocks and maps file changes to Craft cards', () => {
  const diff = '--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n@@ -10 +10 @@\n-a\n+b\n\\ No newline at end of file';
  expect(diffToEdits(diff)).toEqual([{ oldText: 'keep\nold', newText: 'keep\nnew' }, { oldText: 'a', newText: 'b' }]);
  const cards = fileChangeCards({ id: 'fc', changes: [
    { path: '/w/new.txt', kind: { type: 'add' }, diff: 'hello\n' },
    { path: '/w/x.ts', kind: { type: 'update', move_path: null }, diff },
    { path: '/w/gone.txt', kind: { type: 'delete' }, diff: '' },
  ] });
  expect(cards.map(c => [c.toolUseId, c.toolName, c.displayName])).toEqual([
    ['fc#0', 'Write', 'Write File'], ['fc#1', 'Edit', 'Edit File'], ['fc#2', 'Write', 'Delete File'],
  ]);
  expect(cards[1]!.input).toMatchObject({ file_path: '/w/x.ts', old_string: 'keep\nold', new_string: 'keep\nnew' });
});

test('maps a turn: commentary is intermediate, failures and declines are errors, open tools close', () => {
  const mapper = new CodexTurnEventMapper(T, TURN);
  const n = (method: string, params: Record<string, unknown>) => mapper.map(method, { threadId: T, turnId: TURN, ...params });
  n('item/started', { item: { type: 'agentMessage', id: 'c', phase: 'commentary', text: '' } });
  expect(n('item/agentMessage/delta', { itemId: 'c', delta: 'x' })).toEqual([]);
  expect(n('item/completed', { item: { type: 'agentMessage', id: 'c', phase: 'commentary', text: 'Looking…' } }))
    .toEqual([{ type: 'text_complete', text: 'Looking…', isIntermediate: true, turnId: TURN }]);
  n('item/started', { item: { type: 'commandExecution', id: 'k', command: 'false' } });
  expect(n('item/completed', { item: { type: 'commandExecution', id: 'k', status: 'completed', exitCode: 1, aggregatedOutput: 'boom' } }))
    .toEqual([{ type: 'tool_result', toolUseId: 'k', toolName: 'Bash', result: 'boom\n\nExit code: 1', isError: true, turnId: TURN }]);
  n('item/started', { item: { type: 'fileChange', id: 'f', changes: [{ path: '/a', kind: { type: 'add' }, diff: 'x' }] } });
  expect(n('item/completed', { item: { type: 'fileChange', id: 'f', status: 'declined', changes: [{ path: '/a', kind: { type: 'add' }, diff: 'x' }] } }))
    .toMatchObject([{ toolUseId: 'f', isError: true, result: 'Change was declined.' }]);
  n('item/started', { item: { type: 'webSearch', id: 'w', query: 'q' } });
  expect(mapper.closeOpenTools('Interrupted.')).toMatchObject([{ toolUseId: 'w', isError: true }]);
  // Events for another turn are ignored.
  expect(mapper.map('item/completed', { threadId: T, turnId: 'other', item: { type: 'agentMessage', id: 'z', text: 'no' } })).toEqual([]);
  mapper.map('turn/completed', { threadId: T, turn: { id: TURN, status: 'failed', error: { message: 'usage limit reached' } } });
  expect(mapper.outcome).toEqual({ status: 'failed', message: 'usage limit reached' });
});

test('model list entries become selectable Craft models; hidden ones are dropped', () => {
  expect(toNativeCodexModel({
    id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', hidden: false, isDefault: true,
    defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'max' }],
    inputModalities: ['text', 'image'], description: 'Frontier',
  }, { 'gpt-6.2-sol': 500_000 })).toEqual({
    isDefault: true, defaultEffort: 'low', efforts: ['low', 'max'],
    definition: {
      id: 'codex/gpt-6.2-sol', name: 'GPT-6.2-Sol', shortName: 'GPT-6.2-Sol', description: 'Frontier', provider: 'codex',
      contextWindow: 500_000, supportsThinking: true, supportsUltraThinking: false, supportsImages: true,
    },
  });
  expect(toNativeCodexModel({ model: 'secret', hidden: true })).toBeUndefined();
});

test('Codex gets user/locale/proxy variables but never Craft server secrets', () => {
  const env = buildCodexEnv(
    { executable: '/x/codex', profileDir: '/p', pathDirs: ['/x'], disabledFeatures: [] },
    { HOME: '/home/u', USER: 'u', LANG: 'C.UTF-8', PATH: '/usr/bin', HTTPS_PROXY: 'http://p', CRAFT_SERVER_TOKEN: 't', OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'a' },
  );
  expect(env).toEqual({ HOME: '/home/u', USER: 'u', LANG: 'C.UTF-8', HTTPS_PROXY: 'http://p', CODEX_HOME: '/p', PATH: '/x:/usr/bin' });
});

test('nests Codex sub-agent work under an Agent card like Claude subagents (live sequence)', () => {
  const CHILD = '01a263dd-09d9-7ab1-8855-40ff384d9664';
  const GRAND = '01a263dd-0000-7ab1-8855-40ff384d0000';
  const mapper = new CodexTurnEventMapper(T, TURN);
  const root = (method: string, item: Record<string, unknown>) => mapper.map(method, { threadId: T, turnId: TURN, item });
  const child = (thread: string, method: string, item: Record<string, unknown>) => mapper.map(method, { threadId: thread, turnId: 'child-turn', item });

  // Unknown threads are ignored until announced.
  expect(child(CHILD, 'item/started', { type: 'commandExecution', id: 'early', command: 'x' })).toEqual([]);
  const start = root('item/started', { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: CHILD, agentPath: '/root/echo_check', model: 'gpt-6-luna' });
  expect(start).toEqual([{
    type: 'tool_start', toolName: 'Agent', toolUseId: `codex-agent:${CHILD}`, turnId: TURN,
    input: { description: 'Echo check', subagent_type: 'Codex', model: 'gpt-6-luna', agent_path: '/root/echo_check' },
    displayName: 'Sub-agent', intent: 'Echo check',
  }]);
  expect(root('item/completed', { type: 'subAgentActivity', id: 'a1', kind: 'started', agentThreadId: CHILD })).toEqual([]);
  // The wait call itself is not a card.
  expect(root('item/started', { type: 'collabAgentToolCall', id: 'w', tool: 'wait', receiverThreadIds: [], agentsStates: {} })).toEqual([]);

  expect(child(CHILD, 'item/started', { type: 'commandExecution', id: 'c1', command: "/usr/bin/zsh -lc 'echo sub-agent-ok'" }))
    .toMatchObject([{ type: 'tool_start', toolName: 'Bash', toolUseId: 'c1', parentToolUseId: `codex-agent:${CHILD}`, input: { command: 'echo sub-agent-ok' } }]);
  expect(child(CHILD, 'item/completed', { type: 'commandExecution', id: 'c1', status: 'completed', exitCode: 0, aggregatedOutput: 'sub-agent-ok\n' }))
    .toMatchObject([{ type: 'tool_result', toolUseId: 'c1', parentToolUseId: `codex-agent:${CHILD}`, isError: false }]);

  // Nested sub-agent spawned by the child.
  expect(child(CHILD, 'item/started', { type: 'subAgentActivity', id: 'a2', kind: 'started', agentThreadId: GRAND, agentPath: '/root/echo_check/deeper' }))
    .toMatchObject([{ toolName: 'Agent', toolUseId: `codex-agent:${GRAND}`, parentToolUseId: `codex-agent:${CHILD}` }]);
  expect(child(GRAND, 'item/started', { type: 'webSearch', id: 'ws', query: 'q' }))
    .toMatchObject([{ parentToolUseId: `codex-agent:${GRAND}` }]);

  // The child's answer becomes its card result, not a root reply.
  expect(child(CHILD, 'item/completed', { type: 'agentMessage', id: 'm', phase: 'final_answer', text: 'sub-agent-ok' })).toEqual([]);
  expect(root('item/completed', { type: 'subAgentActivity', id: 'a3', kind: 'completed', agentThreadId: CHILD }))
    .toEqual([{ type: 'tool_result', toolUseId: `codex-agent:${CHILD}`, toolName: 'Agent', result: 'sub-agent-ok', isError: false, turnId: TURN }]);
  // Turn teardown closes the grandchild's open search before its card.
  expect(mapper.closeOpenTools('Interrupted.').map(e => e.type === 'tool_result' && e.toolUseId)).toEqual(['ws', `codex-agent:${GRAND}`]);
});

test('Muskeg Hub tools called through the muskeg MCP server keep their Muskeg Hub names and intent', () => {
  expect(mcpCallToolName({ server: 'muskeg', tool: 'linear__list_issues' })).toBe('mcp__linear__list_issues');
  expect(mcpCallToolName({ server: 'muskeg', tool: 'session__SubmitPlan' })).toBe('mcp__session__SubmitPlan');
  expect(mcpCallToolName({ server: 'other', tool: 'x' })).toBe('mcp__other__x');
  const mapper = new CodexTurnEventMapper(T, TURN);
  const n = (method: string, item: Record<string, unknown>) => mapper.map(method, { threadId: T, turnId: TURN, item });
  expect(n('item/started', { type: 'mcpToolCall', id: 'm', server: 'muskeg', tool: 'linear__list_issues', arguments: { team: 'core', _intent: 'List issues', _displayName: 'Issues' } }))
    .toEqual([{ type: 'tool_start', toolName: 'mcp__linear__list_issues', toolUseId: 'm', input: { team: 'core' }, intent: 'List issues', displayName: 'Issues', turnId: TURN }]);
  expect(n('item/completed', { type: 'mcpToolCall', id: 'm', server: 'muskeg', tool: 'linear__list_issues', result: { content: [{ type: 'text', text: '3 issues' }] } }))
    .toEqual([{ type: 'tool_result', toolUseId: 'm', toolName: 'mcp__linear__list_issues', result: '3 issues', isError: false, turnId: TURN }]);
});

test('a server named `craft` is not the bridge: it maps to its own mcp__craft__ names, never onto Muskeg Hub tools', () => {
  // The bridge was `craft` before the rename; nothing registers that name now, so a `craft` server is a
  // user-configured one and must not alias to a session/source tool name (which carries special UI and trust).
  expect(mcpCallToolName({ server: 'craft', tool: 'session__SubmitPlan' })).toBe('mcp__craft__session__SubmitPlan');
  expect(mcpCallToolName({ server: 'craft', tool: 'linear__list_issues' })).toBe('mcp__craft__linear__list_issues');
  // A Craft docs source reached through the bridge is the source slug `craft`, not the server name.
  expect(mcpCallToolName({ server: 'muskeg', tool: 'craft__search_spaces' })).toBe('mcp__craft__search_spaces');
  const mapper = new CodexTurnEventMapper(T, TURN);
  expect(mapper.map('item/started', { threadId: T, turnId: TURN, item: { type: 'mcpToolCall', id: 'l', server: 'craft', tool: 'session__SubmitPlan', arguments: {} } }))
    .toEqual([{ type: 'tool_start', toolName: 'mcp__craft__session__SubmitPlan', toolUseId: 'l', input: {}, turnId: TURN }]);
});

test('sub-agent threads a turn re-engages (interacted, sendInput, followupTask, resumeAgent) belong to it without a card (#18)', () => {
  const mapper = new CodexTurnEventMapper(T, TURN);
  const root = (item: Record<string, unknown>, turnId = TURN) => mapper.map('item/started', { threadId: T, turnId, item });
  const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map(x => `01a263b5-${x.repeat(4)}-7e83-8f01-c164de4d9811`);
  expect(mapper.ownsThread(A)).toBe(false);
  expect(root({ type: 'subAgentActivity', id: '1', kind: 'interacted', agentThreadId: A })).toEqual([]);
  expect(root({ type: 'collabAgentToolCall', id: '2', tool: 'sendInput', receiverThreadIds: [B] })).toEqual([]);
  root({ type: 'collabAgentToolCall', id: '3', tool: 'followupTask', receiverThreadIds: [C] });
  root({ type: 'collabAgentToolCall', id: '4', tool: 'resumeAgent', receiverThreadIds: [D] });
  expect([A, B, C, D].map(id => mapper.ownsThread(id))).toEqual([true, true, true, true]);
  // An item from another (earlier) root turn engages nothing for this one.
  root({ type: 'subAgentActivity', id: '5', kind: 'interacted', agentThreadId: E }, 'old-turn');
  expect(mapper.ownsThread(E)).toBe(false);
  // A linked thread's events stay hidden (no card), but the threads it engages are followed.
  expect(mapper.map('item/started', { threadId: A, turnId: 'x', item: { type: 'collabAgentToolCall', id: '6', tool: 'spawnAgent', receiverThreadIds: [E] } })).toEqual([]);
  expect(mapper.ownsThread(E)).toBe(true);
});

test('a late turn/completed or turn/started of a previous turn does not change the current turn (#18 M1)', () => {
  const mapper = new CodexTurnEventMapper(T, 'turn-2');
  // turn/started and turn/completed carry `turn: { id }`, not `turnId`.
  expect(mapper.map('turn/completed', { threadId: T, turn: { id: TURN, status: 'interrupted' } })).toEqual([]);
  expect(mapper.map('turn/started', { threadId: T, turn: { id: TURN, status: 'inProgress' } })).toEqual([]);
  expect(mapper.outcome).toBeUndefined();
  mapper.map('turn/completed', { threadId: T, turn: { id: 'turn-2', status: 'completed' } });
  expect(mapper.outcome).toEqual({ status: 'completed' });
});

test('#38 O4: closeOpenTools closes every sub-agent card with its children first, by toolUseId', () => {
  const mapper = new CodexTurnEventMapper(T, TURN);
  const kids = ['a', 'b', 'c'].map(x => `01a263b5-${x.repeat(4)}-7e83-8f01-c164de4d9811`);
  kids.forEach((id, i) => {
    mapper.map('item/started', { threadId: T, turnId: TURN, item: { type: 'subAgentActivity', id: `s${i}`, kind: 'started', agentThreadId: id, agentPath: `/root/w${i}` } });
    mapper.map('item/started', { threadId: id, turnId: 'child-turn', item: { type: 'webSearch', id: `ws${i}`, query: 'q' } });
  });
  // One card has an answer to hand back; the others close as interrupted.
  mapper.map('item/completed', { threadId: kids[1], turnId: 'child-turn', item: { type: 'agentMessage', id: 'm', phase: 'final_answer', text: 'done b' } });
  const closed = mapper.closeOpenTools('Interrupted.');
  const ids = closed.map(e => e.type === 'tool_result' && e.toolUseId);
  expect(ids).toEqual(['ws0', 'ws1', 'ws2', ...kids.map(id => `codex-agent:${id}`)]);
  const cards = closed.filter(e => e.type === 'tool_result' && isParentTaskTool(e.toolName ?? '')) as Array<{ result: string; isError: boolean }>;
  expect(cards.map(c => [c.result, c.isError])).toEqual([['Interrupted.', true], ['done b', false], ['Interrupted.', true]]);
  // Nothing is left open.
  expect(mapper.closeOpenTools('again')).toEqual([]);
});
