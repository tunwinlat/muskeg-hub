import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { git, integrity, parseLock, requireThat, stable } from '../pi-updater/common.mjs';

export const repo = 'tunwinlat/muskeg-hub';
export const manifestPath = 'packages/shared/package.json';
export const name = '@openai/codex';
export const registry = 'https://registry.npmjs.org';
export const platforms = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];
const keys = [name, ...platforms.map(platform => name + '-' + platform)];

export function manifestVersion(text) {
  const version = JSON.parse(text).dependencies?.[name];
  requireThat(typeof version === 'string' && stable.test(version), 'Codex must have an exact stable pin');
  return version;
}

export function updateManifest(text, version) {
  const previous = manifestVersion(text);
  const line = `    "${name}": "${previous}",`;
  requireThat(text.split('\n').filter(value => value === line).length === 1, 'Unexpected manifest pin layout');
  return text.replace(line, `    "${name}": "${version}",`);
}

export async function get(url, timeout = 30_000) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeout) });
  requireThat(response.ok, `HTTP ${response.status} for ${url}`);
  return response;
}

export function agreedVersion(npm, release) {
  const version = npm.version;
  requireThat(npm.name === name && typeof version === 'string' && stable.test(version)
    && release.draft === false && release.prerelease === false && release.tag_name === `rust-v${version}`,
  'Official npm latest and GitHub stable release disagree');
  return version;
}

export async function latest() {
  const [npm, release] = await Promise.all([
    get(registry + '/@openai%2Fcodex/latest').then(response => response.json()),
    get('https://api.github.com/repos/openai/codex/releases/latest').then(response => response.json()),
  ]);
  return agreedVersion(npm, release);
}

export async function checkStableRelease(version) {
  const release = await (await get(`https://api.github.com/repos/openai/codex/releases/tags/rust-v${version}`)).json();
  agreedVersion({ name, version }, release);
}

const aliases = version => Object.fromEntries(platforms.map(platform => [
  name + '-' + platform, `npm:${name}@${version}-${platform}`,
]));

function entry(version, platform, hash) {
  const [os, cpu] = platform.split('-');
  return [name + '@' + version + (platform ? '-' + platform : ''), '',
    platform ? { os, cpu } : { optionalDependencies: aliases(version), bin: { codex: 'bin/codex.js' } }, hash];
}

export async function metadata(version) {
  return Promise.all(['', ...platforms].map(async platform => {
    const full = version + (platform ? '-' + platform : '');
    const url = `${registry}/@openai/codex/-/codex-${full}.tgz`;
    const data = await (await get(`${registry}/@openai%2Fcodex/${full}`)).json();
    const expected = entry(version, platform, data.dist?.integrity);
    const [os, cpu] = platform.split('-');
    requireThat(data.name === name && data.version === full && data.dist?.tarball === url
      && integrity.test(data.dist.integrity) && !data.deprecated
      && ['dependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'scripts']
        .every(field => Object.keys(data[field] ?? {}).length === 0)
      && (!data.libc || data.libc.length === 0)
      && isDeepStrictEqual(data.optionalDependencies ?? {}, expected[2].optionalDependencies ?? {})
      && isDeepStrictEqual(data.bin ?? {}, expected[2].bin ?? {})
      && isDeepStrictEqual(data.os ?? [], platform ? [os] : [])
      && isDeepStrictEqual(data.cpu ?? [], platform ? [cpu] : []), `Unexpected npm metadata for ${full}`);
    return { url, entry: expected };
  }));
}

export async function verifyTarballs(records) {
  // Stream each digest without unpacking or executing any platform package.
  await Promise.all(records.map(async record => {
    const response = await get(record.url, 240_000);
    const hash = createHash('sha512');
    for await (const chunk of response.body) hash.update(chunk);
    requireThat('sha512-' + hash.digest('base64') === record.entry[3], `Tarball integrity mismatch at ${record.url}`);
  }));
}

export function checkLock(before, after, previous, version, records) {
  const lock = parseLock(before);
  requireThat(lock.workspaces['packages/shared'].dependencies[name] === previous, 'Unexpected baseline workspace pin');
  const pinLine = `        "${name}": "${previous}",`;
  requireThat(before.split('\n').filter(line => line === pinLine).length === 1, 'Unexpected lock pin layout');
  const found = new Set();
  const expected = before.split('\n').map(line => {
    if (line === pinLine) return `        "${name}": "${version}",`;
    const key = /^    "([^"]+)": \[/.exec(line)?.[1];
    if (!keys.includes(key)) return line;
    const index = keys.indexOf(key);
    const baseline = lock.packages[key];
    requireThat(!found.has(key) && integrity.test(baseline?.[3])
      && isDeepStrictEqual(baseline, entry(previous, platforms[index - 1] ?? '', baseline[3])),
    `Unexpected baseline resolution for ${key}`);
    found.add(key);
    return line.replaceAll(`@${previous}`, `@${version}`).replace(baseline[3], records[index].entry[3]);
  }).join('\n');
  requireThat(found.size === keys.length && expected === after, 'Bun lock changed outside the exact Codex resolutions');
  const candidate = parseLock(after);
  requireThat(keys.every((key, index) => isDeepStrictEqual(candidate.packages[key], records[index].entry)),
    'Bun lock Codex resolution differs from npm');
}

export function checkPinScope(ref, readFile) {
  const paths = git('ls-tree', '-rz', '--name-only', ref).split('\0').filter(path => /(^|\/)package\.json$/.test(path));
  for (const path of paths) {
    const manifest = JSON.parse(readFile(path));
    for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'patchedDependencies']) {
      for (const [key, value] of Object.entries(manifest[section] ?? {})) {
        if (path === manifestPath && section === 'dependencies' && key === name) continue;
        requireThat(!key.startsWith(name) && !JSON.stringify(value).includes('npm:' + name),
          `Unexpected Codex dependency at ${path} (${section})`);
      }
    }
  }
}
