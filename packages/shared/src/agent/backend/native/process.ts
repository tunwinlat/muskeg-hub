import { execFile, spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, read, realpathSync, rmdirSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { currentProtectedReadPaths } from '../../core/current-protected-paths.ts'
import { hasAliasedProtectedFiles } from '../../core/verified-read.ts'
import { resolveConfigDir } from '../../../config/paths.ts'
import { resolveManagedRuntime } from './managed-runtime.ts'
import type { NativeArtifact } from './artifact-catalog.ts'
import type { NativeProvider } from './types.ts'

let isolationAvailable: boolean | undefined
const readFd = promisify(read)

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

export function findExternalRuntime(provider: NativeProvider, home = homedir()) {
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

export function findRuntime(provider: NativeProvider, home = homedir()) {
  return resolveManagedRuntime(provider)?.path ?? findExternalRuntime(provider, home)
}

export function nativeEnvironment(source = process.env, home = homedir(), setup = false) {
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true', MUSE_NO_AUTO_UPDATE: '1' }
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

const musePersistentProfiles = ['.config/muse', '.local/share/muse'] as const
const museProfiles = [...musePersistentProfiles, '.cache/muse']

function protectedNativePaths(home: string, privateFolders: readonly string[] = []) {
  return [...currentProtectedReadPaths(), ...privateFolders.map(folder => existsSync(folder) ? realpathSync(folder) : resolve(folder)),
    resolve(resolveConfigDir()), join(home, '.craft-agent')]
}

function rejectProtectedOverlap(path: string, denied: readonly string[]) {
  if (denied.some(secret => contains(path, secret) || contains(secret, path))) throw new UnsupportedHost()
}

function museProfileDirectory(home: string, profile: string, create = false): string | undefined {
  const uid = process.getuid?.()
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  let fd = openSync(home, flags)
  let path = home
  const check = (forbiddenMode: number) => {
    const entry = fstatSync(fd)
    if (entry.uid !== uid || (entry.mode & forbiddenMode) ||
      realpathSync(`/proc/self/fd/${fd}`) !== path) throw new UnsupportedHost()
  }
  try {
    check(0o022)
    const components = profile.split('/')
    for (const [index, component] of components.entries()) {
      // Create through the validated parent handle and never follow the leaf.
      const child = `/proc/self/fd/${fd}/${component}`
      let next: number
      try { next = openSync(child, flags) }
      catch (error) {
        const { code } = error as NodeJS.ErrnoException
        if (code === 'ENOTDIR' || code === 'ELOOP') throw new UnsupportedHost()
        if (code !== 'ENOENT') throw error
        if (!create) return
        try { mkdirSync(child, { mode: 0o700 }) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        next = openSync(child, flags)
      }
      const previous = fd
      fd = next
      closeSync(previous)
      path = join(path, component)
      check(index === components.length - 1 ? 0o077 : 0o022)
    }
    return path
  } finally { closeSync(fd) }
}

function prepareMuseProfile(home: string) {
  const denied = protectedNativePaths(home)
  for (const profile of musePersistentProfiles) rejectProtectedOverlap(join(home, profile), denied)
  for (const profile of musePersistentProfiles) museProfileDirectory(home, profile, true)
}

// Expose only the selected checkout, provider profile, and system runtime.
// Fail closed even in Execute mode when the host cannot isolate built-in tools.
export function sandboxArgs(provider: NativeProvider, executable: string, workspace: string, home = homedir(), privateFolders: readonly string[] = [],
  executableMount = executable) {
  if (process.platform !== 'linux' || !isAbsolute(workspace) || !existsSync('/usr/bin/bwrap')) throw new UnsupportedHost()
  if (hasAliasedProtectedFiles()) throw new UnsupportedHost()
  const cwd = realpathSync(workspace)
  const denied = protectedNativePaths(home, privateFolders)
  const validate = (path: string) => rejectProtectedOverlap(path, denied)
  validate(cwd)
  // Only the selected managed executable may cross the profile boundary, as a read-only file.
  if (resolveManagedRuntime(provider)?.path !== executable) validate(executable)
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
  const profiles = provider === 'muse' ? museProfiles : ['.gemini']
  args.push('--dir', home)
  for (const profile of profiles) {
    const path = join(home, profile)
    if (contains(cwd, path) || contains(path, cwd)) throw new UnsupportedHost()
    if (provider === 'muse' ? !museProfileDirectory(home, profile) : !existsSync(path)) continue
    validate(path)
    if (realpathSync(path) !== path) throw new UnsupportedHost()
    args.push('--bind', path, path)
  }
  args.push('--bind', cwd, cwd, '--chdir', cwd, '--ro-bind', executableMount, '/native-agent', '--', '/native-agent')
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

/** Account RPCs need the vendor profile and an empty working directory. */
export function startConfinedSetup(provider: NativeProvider, purpose?: 'muse-login') {
  if (!supportsIsolation()) throw new UnsupportedHost()
  if (purpose === 'muse-login') {
    if (provider !== 'muse') throw new UnsupportedHost()
    prepareMuseProfile(homedir())
  }
  const directory = mkdtempSync(join(tmpdir(), 'native-account-'))
  try { return startNative(provider, directory) }
  catch (error) {
    try { rmdirSync(directory) } catch { /* Leave unexpected contents untouched. */ }
    throw error
  }
}

export function remoteAntigravityRuntime() {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !supportsIsolation()) return undefined
  const runtime = resolveManagedRuntime('antigravity')
  // The headless prompt and challenge shape were checked on the pinned 1.6.4 binary.
  return runtime?.version === '1.6.4' ? runtime.path : undefined
}

export async function startRemoteAntigravityLogin(signal: AbortSignal) {
  const binary = remoteAntigravityRuntime()
  if (!binary) throw new UnsupportedHost()
  // Pin the extracted executable as well as the installer archive. The receipt alone
  // does not authorize an executable to receive a user's Google authorization code.
  const fd = openSync(binary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd)
    if (!before.isFile() || before.nlink !== 1 || before.size !== 377484264 ||
      before.uid !== process.getuid?.() || (before.mode & 0o222)) throw new UnsupportedHost()
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(1024 * 1024)
    let position = 0
    while (position < before.size) {
      signal.throwIfAborted()
      const { bytesRead } = await readFd(fd, buffer, 0, Math.min(buffer.length, before.size - position), position)
      if (!bytesRead) throw new UnsupportedHost()
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    const after = fstatSync(fd)
    if (before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs ||
      hash.digest('hex') !== '043f28fec0cb2dcf11e48e3789bef1c3588ed820a852bb0f02ddcd666132c9b9') throw new UnsupportedHost()
    signal.throwIfAborted()
    return launchRemoteAntigravityLogin(binary, fd)
  } finally {
    closeSync(fd)
  }
}

function launchRemoteAntigravityLogin(binary: string, fd: number) {
  const home = homedir()
  const profile = join(home, '.gemini')
  try { mkdirSync(profile, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const stat = lstatSync(profile)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022)) throw new UnsupportedHost()
  const cwd = mkdtempSync(join(tmpdir(), 'antigravity-login-'))
  try {
    const args = sandboxArgs('antigravity', binary, cwd, home, [], '/proc/self/fd/3')
    const child = spawn('/usr/bin/bwrap', [...args, 'login', '--no-browser'], {
      cwd, env: nativeEnvironment({}, home), stdio: ['pipe', 'pipe', 'pipe', fd], windowsHide: true,
    }) as ChildProcessWithoutNullStreams
    return { child, cwd }
  } catch (error) {
    rmdirSync(cwd)
    throw error
  }
}

// Keep installer smoke execution behind the host gate and out of the vendor's real profile.
const MANAGED_PROBE_CWD = '/tmp' // Inside the probe's private mount namespace.
function managedProbeArgs(executable: string, command: string) {
  if (!supportsIsolation() || process.platform !== 'linux') throw new UnsupportedHost()
  const args = ['--die-with-parent', '--new-session', '--unshare-all', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']
  for (const location of ['/usr', '/bin', '/lib', '/lib64', '/etc/ld.so.cache']) {
    if (existsSync(location)) args.push('--ro-bind', location, location)
  }
  args.push('--ro-bind', executable, '/native-agent', '--chdir', MANAGED_PROBE_CWD, '--', '/native-agent', command)
  return args
}

export function startManagedProbe(provider: NativeProvider, executable: string) {
  const cwd = MANAGED_PROBE_CWD
  const child = spawn('/usr/bin/bwrap', managedProbeArgs(executable, provider === 'muse' ? 'serve' : 'acp'), {
    env: nativeEnvironment({}, cwd), stdio: 'pipe', windowsHide: true,
  })
  return { child, cwd }
}

export async function probeManagedNative(executable: string, artifact: NativeArtifact, signal: AbortSignal) {
  const args = managedProbeArgs(executable, '--version')
  const output = await new Promise<string>((ok, fail) => {
    execFile('/usr/bin/bwrap', args, { signal, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 16_384,
      env: nativeEnvironment({}, MANAGED_PROBE_CWD) }, (error, stdout) => error ? fail(error) : ok(stdout))
  })
  if (!output.split(/\s+/).includes(artifact.version)) throw new Error('Unexpected native runtime version')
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
