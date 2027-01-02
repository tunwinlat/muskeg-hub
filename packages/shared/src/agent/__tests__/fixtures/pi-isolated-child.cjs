const readline = require('node:readline');
const fs = require('node:fs');
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 250));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  fs.appendFileSync(process.env.FIXTURE_LOG, `${msg.type}\n`);
  const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
  if (msg.type === 'init' && process.env.FIXTURE_MODE !== 'readiness') send({ type: 'ready' });
  if (msg.type === 'set_auto_compaction') send({ type: 'set_auto_compaction_result', id: msg.id, success: true, enabled: msg.enabled });
  if (msg.type === 'mini_completion' && process.env.FIXTURE_MODE === 'success') send({ type: 'mini_completion_result', id: msg.id, text: 'synthetic' });
});
