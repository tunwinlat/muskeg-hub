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
    if (scenario === 'valid-callback') setTimeout(() => send({ method: 'turn/completed', params: {
      threadId: 'eec07e57-f42f-4e3a-97fa-1042fc8aa205', turn: { id: 'eec07e57-f42f-4e3a-97fa-1042fc8aa206', status: 'completed' } } }), 20);
    return;
  }
  if (!request.method) return;
  appendFileSync(trace, request.method + '\n');
  if (request.id === undefined) return;
  let result = {};
  if (request.method === 'account/read') result = { account: null, requiresOpenaiAuth: false };
  if (request.method === 'config/read') result = { config: { model_provider: 'fixture' } };
  if (request.method === 'configRequirements/read') {
    result = { requirements: null };
    if (scenario === 'managed-hook') result.requirements = { hooks: { SessionStart: [{ command: 'synthetic' }] } };
    if (scenario === 'unknown-hooks') result.requirements = { hooks: [] };
    if (scenario === 'missing-requirements') result = {};
    if (scenario === 'malformed-requirements') result.requirements = [];
  }
  if (request.method === 'turn/start' && scenario === 'valid-callback') {
    waiting = { id: request.id, result: { turn: { id: 'eec07e57-f42f-4e3a-97fa-1042fc8aa206' } } };
    send({ id: 'approval', method: 'item/commandExecution/requestApproval', params: { threadId: request.params.threadId,
      turnId: 'eec07e57-f42f-4e3a-97fa-1042fc8aa206', command: 'synthetic-side-effect' } });
    return;
  }
  if (request.method === 'thread/start') {
    const cwd = request.params.cwd;
    const thread = { id: 'eec07e57-f42f-4e3a-97fa-1042fc8aa205', ephemeral: true, path: null,
      forkedFromId: null, parentThreadId: null, turns: [], cwd, model: 'gpt-5.4', modelProvider: 'fixture' };
    result = { thread, cwd, model: 'gpt-5.4', modelProvider: 'fixture', approvalPolicy: 'untrusted',
      approvalsReviewer: 'user', isolatedDynamicTools: true, sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [] };
    if (scenario === 'missing-ephemeral') delete thread.ephemeral;
    if (scenario === 'saved-path') thread.path = '/saved';
    if (scenario === 'parent') thread.parentThreadId = 'old';
    if (scenario === 'wrong-model') result.model = 'other';
    if (scenario === 'wrong-provider') result.modelProvider = 'other';
    if (scenario === 'unsafe-sandbox') result.sandbox = { type: 'dangerFullAccess' };
    if (scenario === 'network') result.sandbox.networkAccess = true;
    if (scenario === 'approval-policy') result.approvalPolicy = 'never';
    if (scenario === 'instruction-source') result.instructionSources = ['/unexpected'];
    if (scenario === 'no-isolation') delete result.isolatedDynamicTools;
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
