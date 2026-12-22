import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

export const scope = '@earendil-works/';
export const sdk = ['pi-ai', 'pi-agent-core', 'pi-coding-agent'].map(name => scope + name);
export const registry = 'https://registry.npmjs.org';
export const isPi = name => name.startsWith(scope + 'pi-');
export const stable = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
export const integrity = /^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/;
export const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });
export const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides', 'resolutions'];
export const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 << 20 });
export const read = path => readFileSync(path, 'utf8');
export const json = path => JSON.parse(read(path));
export function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

export function trackedManifests() {
  return git('ls-files', '-z').split('\0').filter(path => /(^|\/)package\.json$/.test(path));
}

export function pins(manifests) {
  const found = sdk.map(() => new Set());
  for (const manifest of Object.values(manifests)) {
    for (const section of sections) {
      for (const [name, version] of Object.entries(manifest[section] ?? {})) {
        if (isPi(name)) {
          requireThat(sdk.includes(name), `Unexpected Pi pin ${name}; review updater scope`);
          found[sdk.indexOf(name)].add(version);
        }
      }
    }
  }
  const [version] = found[0];
  requireThat(stable.test(version) && found.every(values => values.size === 1 && values.has(version)),
    'Repository Pi pins must be aligned exact stable versions');
  return version;
}

const patchPath = (name, version) => `patches/${name.replace('/', '%2F')}@${version}.patch`;

function registeredPiPatches(manifest, version) {
  const registered = {};
  for (const [key, path] of Object.entries(manifest.patchedDependencies ?? {})) {
    if (!isPi(key)) continue;
    const name = key.slice(0, key.lastIndexOf('@'));
    requireThat(sdk.includes(name) && key === `${name}@${version}` && path === patchPath(name, version),
      `Review the unexpected Pi patch registration ${key} (${path})`);
    registered[name] = path;
  }
  for (const name of sdk) {
    // The Pi AI auth fix was introduced with the 1.11.0 upgrade.
    if (name === sdk[0] && compare(version, '1.11.0') < 0) continue;
    requireThat(Object.hasOwn(registered, name), `Review the missing required Pi patch for ${name}@${version}`);
  }
  return registered;
}

export function changes(manifests, from, to) {
  const changed = {};
  const patches = {};
  for (const [path, manifest] of Object.entries(manifests)) {
    const copy = structuredClone(manifest);
    for (const section of sections) {
      for (const name of sdk) {
        if (Object.hasOwn(copy[section] ?? {}, name)) copy[section][name] = to;
      }
    }
    if (path === 'package.json') {
      for (const [name, oldPath] of Object.entries(registeredPiPatches(manifest, from))) {
        const newPath = patchPath(name, to);
        if (oldPath !== newPath) {
          delete copy.patchedDependencies[`${name}@${from}`];
          copy.patchedDependencies[`${name}@${to}`] = newPath;
        }
        patches[oldPath] = { name, newPath };
      }
    }
    if (!isDeepStrictEqual(copy, manifest)) changed[path] = copy;
  }
  return { manifests: changed, patches };
}

// Bun's generated lock is JSON with trailing commas. Preserve quoted strings while removing commas.
export function parseLock(text) {
  return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token));
}

export function checkLock(lock, manifests, version, metadata = {}) {
  for (const [path, workspace] of Object.entries(lock.workspaces)) {
    for (const section of sections.slice(0, 4)) {
      for (const name of sdk) {
        const expected = manifests[path ? `${path}/package.json` : 'package.json']?.[section]?.[name];
        requireThat(workspace[section]?.[name] === expected, `Lock workspace pin differs at ${path || 'root'}: ${name}`);
      }
    }
  }
  for (const name of new Set([...sdk, ...Object.keys(metadata)])) requireThat(lock.packages[name]?.[0] === name + "@" + version, `Missing root lock resolution for ${name}`);
  for (const [key, entry] of Object.entries(lock.packages)) {
    const name = entry[0].split('@').slice(0, -1).join('@');
    if (!isPi(name)) continue;
    requireThat(entry[0] === `${name}@${version}` && entry[1] === '' && integrity.test(entry.at(-1)),
      `Unexpected lock resolution for ${key}`);
    if (metadata[name]) {
      requireThat(entry.at(-1) === metadata[name].dist.integrity, `Registry integrity differs from Bun lock for ${name}`);
      for (const [dep, range] of Object.entries(metadata[name].dependencies ?? {})) {
        if (isPi(dep)) requireThat(entry[2]?.dependencies?.[dep] === range, `Registry dependency differs from Bun lock for ${name} → ${dep}`);
      }
    }
    for (const section of sections.slice(0, 4)) {
      for (const [dep, range] of Object.entries(entry[2]?.[section] ?? {})) {
        if (isPi(dep)) requireThat(range === version && lock.packages[dep], `Unaligned lock dependency ${name} → ${dep}`);
      }
    }
  }
  const root = manifests['package.json'];
  registeredPiPatches(root, version);
  requireThat(isDeepStrictEqual(lock.patchedDependencies, root.patchedDependencies),
    'Lock patch entries differ from the root manifest');
}

export function checkLockTransition(before, after) {
  const { workspaces: oldWorkspaces, packages: oldPackages, patchedDependencies: oldPatches, ...oldConfig } = before;
  const { workspaces, packages, patchedDependencies, ...config } = after;
  requireThat(isDeepStrictEqual(config, oldConfig), 'Unexpected lock configuration change');
  const withoutPi = entries => Object.fromEntries(Object.entries(entries).map(([path, value]) => [
    path, Object.fromEntries(Object.entries(value).map(([section, deps]) => [
      section, sections.includes(section) ? Object.fromEntries(Object.entries(deps).filter(([name]) => !isPi(name))) : deps,
    ])),
  ]));
  requireThat(isDeepStrictEqual(withoutPi(workspaces), withoutPi(oldWorkspaces)), 'Unexpected workspace pin changes');
  const knownEntries = new Set(Object.values(oldPackages).map(entry => JSON.stringify(entry)));
  for (const [path, entry] of Object.entries(packages)) {
    if (knownEntries.has(JSON.stringify(entry))) continue;
    requireThat(/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+@\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]+)?$/i.test(entry[0])
      && entry.length === 4 && entry[1] === '' && integrity.test(entry[3]),
    `New lock resolution is not an integrity-pinned npm package: ${path}`);
  }
}
