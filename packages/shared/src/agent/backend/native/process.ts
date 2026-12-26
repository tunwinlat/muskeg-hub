import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { accessSync, constants, existsSync, mkdtempSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { currentProtectedReadPaths } from '../../core/current-protected-paths.ts'
import { hasAliasedProtectedFiles } from '../../core/verified-read.ts'
import { resolveConfigDir } from '../../../config/paths.ts'
import type { NativeProvider } from './types.ts'

let isolationAvailable: boolean | undefined

export function supportsIsolation(): boolean {
  if (process.platform !== 'linux' || !existsSync('/usr/bin/bwrap')) return false
  if (isolationAvailable === undefined) {
    const probe = spawnSync('/usr/bin/bwrap', ['--die-with-parent', '--new-session',
      '--unshare-all', '--share-net', '--ro-bind', '/usr', '/usr', '--ro-bind-try', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--', '/usr/bin/true'],
      { timeout: 2500, stdio: 'ignore', env: {} })
    isolationAvailable = probe.status === 0
  }
  return isolationAvailable
}

export class MissingRuntime extends Error {}
export class UnsupportedHost extends Error {}

export function findRuntime(provider: NativeProvider, home = homedir()) {
  const name = provider === 'antigravity' ? 'agy' : 'muse'
  const windows = process.platform === 'win32'
  const roots = windows
    ? [join(home, '.local', 'bin'), join(home, 'AppData', 'Local', name, 'bin')]
    : [join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin']
  for (const root of roots) {
    try {
      const path = realpathSync(join(root, windows ? name + '.exe' : name))
      const stat = statSync(path)
      if (!stat.isFile() || (!windows && (stat.mode & 0o022 || ![0, process.getuid?.()].includes(stat.uid)))) continue
      accessSync(path, constants.X_OK)
      return path
    } catch { /* Try the next installation directory. */ }
  }
  throw new MissingRuntime()
}

export function nativeEnvironment(source = process.env, home = homedir(), setup = false) {
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' }
  if (process.platform === 'win32') {
    const system = source.SystemRoot ?? 'C:\\Windows'
    Object.assign(env, { SystemRoot: system, PATH: join(system, 'System32'), USERPROFILE: home,
      APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
      TEMP: tmpdir(), TMP: tmpdir() })
  }
  if (setup) {
    for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY']) {
      if (source[k]) env[k] = source[k]
    }
  }
  return env
}

function contains(a: string, b: string) {
  const diff = relative(a, b)
  return !isAbsolute(diff) && diff !== '..' && !diff.startsWith('..' + sep)
}

// Expose only the selected checkout, provider profile, and system runtime.
// Fail closed even in Execute mode when the host cannot isolate built-in tools.
export function sandboxArgs(provider: NativeProvider, executable: string, workspace: string, home = homedir(), privateFolders: readonly string[] = []) {
  if (process.platform !== 'linux' || !isAbsolute(workspace) || !existsSync('/usr/bin/bwrap')) throw new UnsupportedHost()
  if (hasAliasedProtectedFiles()) throw new UnsupportedHost()
  const cwd = realpathSync(workspace)
  const denied = [...currentProtectedReadPaths(), ...privateFolders.map(folder => existsSync(folder) ? realpathSync(folder) : resolve(folder)), resolve(resolveConfigDir()), join(home, '.craft-agent')]
  const validate = (path: string) => {
    if (denied.some(secret => contains(path, secret) || contains(secret, path))) throw new UnsupportedHost()
  }
  validate(cwd)
  validate(executable)
  if ([home, '/usr', '/etc', '/dev', '/proc', '/sys', '/run', '/tmp'].some(root => contains(cwd, root)) ||
      ['/usr', '/etc', '/dev', '/proc', '/sys', '/run'].some(root => contains(root, cwd)) ||
      contains(cwd, executable)) throw new UnsupportedHost()
  const args = ['--die-with-parent', '--new-session', '--unshare-all', '--share-net', '--proc', '/proc',
    '--dev', '/dev', '--tmpfs', '/tmp']
  for (const path of ['/usr', '/bin', '/lib', '/lib64', '/etc/ssl', '/etc/resolv.conf', '/etc/hosts',
    '/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/etc/ld.so.cache', '/etc/alternatives']) {
    if (!existsSync(path)) continue
    validate(realpathSync(path))
    args.push('--ro-bind', path, path)
  }
  const profiles = provider === 'muse' ? ['.config/muse', '.local/share/muse', '.cache/muse'] : ['.gemini']
  args.push('--dir', home)
  for (const profile of profiles) {
    const path = join(home, profile)
    if (contains(cwd, path) || contains(path, cwd)) throw new UnsupportedHost()
    if (!existsSync(path)) continue
    validate(path)
    if (realpathSync(path) !== path) throw new UnsupportedHost()
    args.push('--bind', path, path)
  }
  args.push('--bind', cwd, cwd, '--chdir', cwd, '--ro-bind', executable, '/native-agent', '--', '/native-agent')
  return args
}

export function startNative(provider: NativeProvider, workspace?: string, privateFolders?: readonly string[]) {
  // Setup also starts a vendor process. Do not let callers bypass the host capability
  // gate by omitting the workspace, even though setup runs outside the turn sandbox.
  if (!supportsIsolation() || (workspace !== undefined && !isAbsolute(workspace))) throw new UnsupportedHost()
  const binary = findRuntime(provider)
  const args = provider === 'muse' ? ['serve'] : ['acp']
  const setup = workspace === undefined
  const cwd = setup ? mkdtempSync(join(tmpdir(), 'native-setup-')) : realpathSync(workspace)
  const child = spawn(setup ? binary : '/usr/bin/bwrap',
    setup ? args : [...sandboxArgs(provider, binary, cwd, homedir(), privateFolders), ...args],
    { cwd, env: nativeEnvironment(process.env, homedir(), setup), stdio: 'pipe', windowsHide: true })
  return { child, cwd }
}

export function retire(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  child.stdin.destroy()
  child.kill('SIGTERM')
  const kill = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }, 1200)
  kill.unref()
  child.once('exit', () => clearTimeout(kill))
}
