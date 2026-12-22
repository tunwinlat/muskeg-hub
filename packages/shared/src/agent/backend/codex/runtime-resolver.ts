import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';

/**
 * Locate the Codex runtime shipped as the `@openai/codex` npm dependency (its per-platform
 * optional package), like Craft's other bundled runtimes. `CRAFT_CODEX_BINARY` overrides it.
 */
export interface ResolvedCodexRuntime {
  executable: string;
  /** Directories with bundled helpers (codex-code-mode-host, rg) to put first on PATH. */
  pathDirs: string[];
  version?: string;
}

const PLATFORM_PACKAGES: Record<string, string> = {
  'linux-x64': '@openai/codex-linux-x64',
  'linux-arm64': '@openai/codex-linux-arm64',
  'darwin-x64': '@openai/codex-darwin-x64',
  'darwin-arm64': '@openai/codex-darwin-arm64',
  'win32-x64': '@openai/codex-win32-x64',
  'win32-arm64': '@openai/codex-win32-arm64',
};

/** The `@openai/codex` optional dependency that carries the binary for a platform/arch, if any. */
export function codexPlatformPackage(platform: string, arch: string): string | undefined {
  return PLATFORM_PACKAGES[`${platform}-${arch}`];
}

/** Platform/arch whose package to look up; defaults to this process (build checks pass the target). */
export interface CodexRuntimeTarget {
  platform?: string;
  arch?: string;
}

interface CodexPackageLayout {
  entrypoint?: string;
  pathDir?: string;
  version?: string;
}

function fromVendorDir(dir: string): ResolvedCodexRuntime | undefined {
  const layoutPath = join(dir, 'codex-package.json');
  if (!existsSync(layoutPath)) return undefined;
  const layout = JSON.parse(readFileSync(layoutPath, 'utf8')) as CodexPackageLayout;
  const executable = join(dir, layout.entrypoint ?? 'bin/codex');
  if (!existsSync(executable)) return undefined;
  const pathDirs = [dirname(executable), join(dir, layout.pathDir ?? 'codex-path')].filter(d => existsSync(d));
  return { executable, pathDirs, version: layout.version };
}

/** Resolve an explicit binary: its own dir, plus the sibling `codex-path` if this is a vendor layout. */
function fromExecutable(executable: string): ResolvedCodexRuntime | undefined {
  if (!isAbsolute(executable) || !existsSync(executable)) return undefined;
  const binDir = dirname(executable);
  const vendor = fromVendorDir(dirname(binDir));
  if (vendor && vendor.executable === executable) return vendor;
  const pathDir = join(dirname(binDir), 'codex-path');
  return { executable, pathDirs: [binDir, ...(existsSync(pathDir) ? [pathDir] : [])] };
}

export function resolveCodexRuntime(
  env: NodeJS.ProcessEnv = process.env,
  target: CodexRuntimeTarget = {},
): ResolvedCodexRuntime | undefined {
  const override = env.CRAFT_CODEX_BINARY;
  if (override) return fromExecutable(override);
  const pkg = codexPlatformPackage(target.platform ?? process.platform, target.arch ?? process.arch);
  if (!pkg) return undefined;
  try {
    // esbuild leaves import.meta.url empty in Electron's main.cjs, which has a local require.
    const packageRequire = import.meta.url ? createRequire(import.meta.url) : require;
    const root = dirname(packageRequire.resolve(`${pkg}/package.json`));
    const vendor = join(root, 'vendor');
    for (const target of existsSync(vendor) ? readdirSync(vendor) : []) {
      const resolved = fromVendorDir(join(vendor, target));
      if (resolved) return resolved;
    }
  } catch {
    // Optional platform package not installed.
  }
  return undefined;
}
