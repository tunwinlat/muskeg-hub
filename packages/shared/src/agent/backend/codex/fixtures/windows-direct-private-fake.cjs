const { createInterface } = require('node:readline');
const { appendFileSync, writeFileSync } = require('node:fs');
const trace = process.env.MUSKEG_FAKE_TRACE;
const scenario = process.env.MUSKEG_FAKE_CASE;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
let waiting;
createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === 'approval') {
    appendFileSync(trace, 'approval:' + JSON.stringify(request.result ?? request.error) + '\n');
    if (scenario === 'valid-callback' && request.result?.decision === 'accept') writeFileSync(trace + '.side-effect', '');
    if (waiting) send(waiting);
    if (['valid-callback', 'retrospective', 'default-provider', 'config-model'].includes(scenario)) setTimeout(() => send({ method: 'turn/completed', params: {
      threadId: 'eec07e57-f42f-4e3a-97fa-1042fc8aa205', turn: { id: 'eec07e57-f42f-4e3a-97fa-1042fc8aa206', status: 'completed' } } }), 20);
    return;
  }
  if (!request.method) return;
  appendFileSync(trace, request.method + '\n');
  if (request.id === undefined) return;
  let result = {};
  if (request.method === 'account/read') result = { account: null, requiresOpenaiAuth: false };
  if (request.method === 'config/read') result = { config: scenario === 'default-provider' ? {} : { model_provider: 'fixture',
    ...(scenario === 'config-model' ? { model: 'gpt-5.4' } : {}) } };
  if (request.method === 'turn/start' && ['valid-callback', 'retrospective', 'default-provider', 'config-model'].includes(scenario)) {
    send({ id: request.id, result: { turn: { id: 'eec07e57-f42f-4e3a-97fa-1042fc8aa206' } } });
    setTimeout(() => send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId: request.params.threadId,
      turnId: 'eec07e57-f42f-4e3a-97fa-1042fc8aa206', itemId: 'item', command: 'synthetic-side-effect',
      ...(scenario === 'retrospective' ? { grantRoot: '/fixture' } : {}) } }), 20);
    return;
  }
  if (request.method === 'thread/start') {
    appendFileSync(trace, 'model:' + JSON.stringify(request.params.model) + '\n');
    const cwd = request.params.cwd;
    const provider = scenario === 'default-provider' ? 'openai' : 'fixture';
    const thread = { id: 'eec07e57-f42f-4e3a-97fa-1042fc8aa205', sessionId: 'eec07e57-f42f-4e3a-97fa-1042fc8aa205', preview: '', ephemeral: false, path: '/saved',
      forkedFromId: null, parentThreadId: null, attachedToThreadId: null, turns: [], cwd, model: 'gpt-5.4', modelProvider: provider };
    result = { thread, cwd, model: 'gpt-5.4', modelProvider: provider, approvalPolicy: 'untrusted',
      approvalsReviewer: 'user', isolatedDynamicTools: true, sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [] };
    if (scenario === 'missing-ephemeral') delete thread.ephemeral;
    if (scenario === 'saved-path') thread.path = '/saved';
    if (scenario === 'parent') thread.parentThreadId = 'old';
    if (scenario === 'missing-parent') delete thread.parentThreadId;
    if (scenario === 'fork') thread.forkedFromId = 'old';
    if (scenario === 'attached') thread.attachedToThreadId = 'old';
    if (scenario === 'old-turns') thread.turns = [{ id: 'old' }];
    if (scenario === 'old-preview') thread.preview = 'previous prompt';
    if (scenario === 'foreign-session') thread.sessionId = 'other';
    if (scenario === 'missing-turns') delete thread.turns;
    if (scenario === 'wrong-cwd') thread.cwd = '/foreign';
    if (scenario === 'wrong-result-cwd') result.cwd = '/foreign';
    if (scenario === 'wrong-thread-model') thread.model = 'other';
    if (scenario === 'wrong-thread-provider') thread.modelProvider = 'other';
    if (scenario === 'wrong-model') result.model = 'other';
    if (scenario === 'wrong-provider') result.modelProvider = 'other';
    if (scenario === 'unsafe-sandbox') result.sandbox = { type: 'dangerFullAccess' };
    if (scenario === 'network') result.sandbox.networkAccess = true;
    if (scenario === 'approval-policy') result.approvalPolicy = 'never';
    if (scenario === 'instruction-source') result.instructionSources = ['/unexpected'];
    if (scenario === 'no-isolation') delete result.isolatedDynamicTools;
    if (scenario === 'bad-reviewer') result.approvalsReviewer = 'auto_review';
    if (scenario === 'revoke-after-start') writeFileSync(trace + '.revoke', '');
    if (scenario === 'callback') {
      result.isolatedDynamicTools = false;
      waiting = { id: request.id, result };
      send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: {} });
      return;
    }
  }
  send({ id: request.id, result });
});
