// Run this before applying install.mjs in the same native qualification checkout.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAppServerClient } from '../../../../packages/shared/src/agent/backend/codex/app-server-client.ts';

assert.equal(process.platform, 'darwin', 'stock guard control requires native macOS');
const temp = mkdtempSync(join(tmpdir(), 'stock-guard-'));
const executable = join(temp, 'vendor-fixture');
writeFileSync(executable, `#!${process.execPath}\n${String.raw`
import { createInterface } from 'node:readline';
const seen = [];
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  seen.push(method);
  process.stdout.write(JSON.stringify({ id, result: params?.fixtureSeen ? seen : method }) + '\n');
}
`}`, { mode: 0o700, flag: 'wx' });

let client: CodexAppServerClient | undefined;
try {
  client = await CodexAppServerClient.start({ cwd: temp, executable, env: { HOME: temp, TMPDIR: temp } });
  assert.equal(await client.request('account/read', {}), 'account/read');
  assert.equal(await client.request('model/list', {}), 'model/list');
  for (const method of ['thread/start', 'thread/resume', 'thread/fork', 'thread/compact/start', 'turn/start',
    'command/exec', 'config/write', 'future/work']) {
    await assert.rejects(client.request(method, {}, 1000), /Private session isolation/);
  }
  assert.deepEqual(await client.request('model/list', { fixtureSeen: true }),
    ['initialize', 'account/read', 'model/list', 'model/list']);
  console.log('stock_darwin_transport_refusal=pass');
} finally {
  await client?.closeAndWait();
  rmSync(temp, { recursive: true, force: true });
}
