const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { appendFile } = require('node:fs/promises');
const { join } = require('node:path');

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

module.exports = async function verifyAfterPack(context) {
  const { ARCH: arch, RUNNER_TEMP: temp } = process.env;
  assert(context.electronPlatformName === 'darwin' && temp);
  assert(arch === 'arm64' || arch === 'x64');
  const target = arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  const { packager, appOutDir } = context;
  await require(join(packager.projectDir, 'scripts/afterPack.cjs'))(context);

  const vendor = join(appOutDir, packager.appInfo.productFilename + '.app',
    'Contents/Resources/app/node_modules', '@openai/codex-darwin-' + arch, 'vendor', target);
  const reference = join(temp, 'codex-vendor');
  const files = ['bin/codex', 'bin/codex-code-mode-host', 'codex-resources/voice/bin/codex-voice-host'];
  const lines = [];
  for (const file of files) {
    const digest = await sha256(join(vendor, file));
    assert(digest === await sha256(join(reference, file)), 'Packed Codex differs from vendor archive: ' + file);
    lines.push('before-sign ' + digest + ' ' + file);
  }
  lines.push('before_sign_vendor_payload=pass');
  await appendFile(join(temp, 'private-receipt/vendor.txt'), lines.join('\n') + '\n');
};
