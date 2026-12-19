/**
 * Linux AppImage sandbox preflight (#89).
 *
 * The AppImage no longer ships `--no-sandbox` in its desktop entry, so Chromium's namespace sandbox runs
 * wherever the host allows it. Where it can't (Ubuntu 23.10+ restricts unprivileged user namespaces
 * through AppArmor; some hosts disable them), electron-builder's stock AppRun adds `--no-sandbox` by
 * itself, because its probe `unshare -Ur true` fails. Measured on ubuntu-24.04 with the default
 * restriction (docs/releasing.md, "Linux sandbox check"): the probe fails there, so the app starts
 * unsandboxed and silently. A start without the flag and without AppRun dies with Chromium's SUID-sandbox
 * FATAL before any JS runs, so there is nothing for this module to do on that path.
 *
 * This runs in the main process once Electron is ready, before any window exists. When the sandbox is
 * off on a host where it can't work and the user has not opted in, it asks: Quit (the default), continue
 * this time, or always.
 *
 * Opt-in: `ELECTRON_DISABLE_SANDBOX` (Electron's own switch, honoured by the binary before any JS, and
 * kept by an in-app update's relaunch because electron-updater passes `process.env` on) or the "always"
 * marker file in the user data directory. A launcher's `--no-sandbox` is NOT an opt-in on such a host:
 * the stock AppRun injects the same flag, so the two can't be told apart.
 *
 * Pure decision logic plus injected I/O, so it is unit-tested without Electron (linux-sandbox.test.ts).
 *
 * Settings (#117): main records how this process started (`statusFromDecision`) and the App settings page
 * reads it back through a fixed, argument-free IPC channel (`getLinuxSandboxStatus`). The only write the
 * renderer can ask for is `revokeAlwaysChoice`, which deletes the marker at the path main computed itself.
 */

import { SUPPORTED_LANGUAGE_CODES, i18n, setupI18n, type LanguageCode } from '@craft-agent/shared/i18n'
import type { LinuxSandboxStatus, RevokeResult, SandboxStatusCode, StartupSandboxRecord } from '../shared/linux-sandbox'

export type { LinuxSandboxStatus, RevokeResult, SandboxStatusCode, StartupSandboxRecord }

export const NO_SANDBOX_FLAG = '--no-sandbox'
/** Electron's own switch, read natively before JS runs. Documented in the README. */
export const ENV_ELECTRON_DISABLE_SANDBOX = 'ELECTRON_DISABLE_SANDBOX'
/**
 * Test-only. The single accepted value is `quit`: the dialog is skipped and Quit is chosen, so a headless
 * CI run can see the "can't start sandboxed" outcome. It can never select a continue path.
 * Set it as `MUSKEG_TEST_SANDBOX_DIALOG`: the app folds `MUSKEG_*` into `CRAFT_*` and deletes the
 * original before this runs (packages/shared/src/config/env-aliases.ts), so the check reads `CRAFT_*`.
 */
export const ENV_TEST_DIALOG = 'CRAFT_TEST_SANDBOX_DIALOG'
/** Name of the "always continue without the sandbox" marker inside the user data directory. */
export const MARKER_FILE = 'allow-no-sandbox'

export const SYSCTL_RESTRICT_USERNS = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
export const APPARMOR_CURRENT_PATHS = ['/proc/self/attr/apparmor/current', '/proc/self/attr/current'] as const

export type UsernsProbe = 'ok' | 'fail' | 'unknown'

export interface HostFacts {
  platform: NodeJS.Platform
  /**
   * A packaged Linux build (`app.isPackaged`): the AppImage, and an extracted one run through its AppRun,
   * which has no `APPIMAGE` set but gets the same injected flag. Dev and source runs are not packaged.
   */
  isPackaged: boolean
  /**
   * Chromium's sandbox is disabled on the command line: `app.commandLine.hasSwitch('no-sandbox')`, which
   * also covers `--no-sandbox=1` and `-no-sandbox`, not only the exact string.
   */
  noSandboxSwitch: boolean
  env: Readonly<Record<string, string | undefined>>
  /** Value of kernel.apparmor_restrict_unprivileged_userns: '1', '0', or null when the sysctl is absent. */
  restrictUserns: string | null
  /** Name of the AppArmor profile this process is confined by; null when unconfined or not applicable. */
  appArmorProfile: string | null
  /** `unshare -Ur true`: the probe electron-builder's AppRun uses. 'unknown': no `unshare`, or it timed out. */
  usernsProbe: UsernsProbe
  /** The "always" marker exists. */
  markerPresent: boolean
  /** Full path of the marker file (in the user data directory, which can differ per install). */
  markerPath: string
}

export type SandboxDecision =
  | { action: 'proceed'; reason: string; code: SandboxStatusCode; unsandboxed: boolean }
  /** The sandbox is off on a host where it can't work, and nobody opted in. */
  | { action: 'prompt' }

/**
 * True when Chromium's namespace sandbox can't be expected to work on this host: AppArmor restricts user
 * namespaces and this process is not under a profile that allows them, or the AppRun probe didn't pass.
 * A probe that couldn't run ('unknown': no `unshare`, or a timeout) counts as not passing: AppRun's own
 * probe exits 127 without `unshare` and injects the flag, so the app is unsandboxed on such a host.
 */
export function namespaceSandboxUnavailable(f: HostFacts): boolean {
  const restricted = f.restrictUserns === '1' && f.appArmorProfile === null
  return restricted || f.usernsProbe !== 'ok'
}

export function evaluateSandbox(f: HostFacts): SandboxDecision {
  if (f.platform !== 'linux' || !f.isPackaged) return { action: 'proceed', reason: 'not a packaged Linux build', code: 'not-applicable', unsandboxed: false }

  const optedInByEnv = f.env[ENV_ELECTRON_DISABLE_SANDBOX] !== undefined
  const hasFlag = f.noSandboxSwitch

  if (!hasFlag && !optedInByEnv) return { action: 'proceed', reason: 'sandbox enabled', code: 'sandbox-enabled', unsandboxed: false }

  // The sandbox is off (the flag, or Electron's own switch).
  if (optedInByEnv) return { action: 'proceed', reason: `${ENV_ELECTRON_DISABLE_SANDBOX} is set`, code: 'env-disabled', unsandboxed: true }
  if (f.markerPresent) return { action: 'proceed', reason: `the "always continue without the sandbox" choice is saved (${f.markerPath})`, code: 'always-saved', unsandboxed: true }
  if (namespaceSandboxUnavailable(f)) return { action: 'prompt' }
  // The namespace sandbox could run here, so the flag was the user's own choice.
  return { action: 'proceed', reason: `${NO_SANDBOX_FLAG} passed on a host that allows the sandbox`, code: 'flag-allowed-host', unsandboxed: true }
}

// ---------------------------------------------------------------------------------------------------
// Host facts

export interface FactsIO {
  platform: NodeJS.Platform
  /** `app.isPackaged`. */
  isPackaged: boolean
  /** `app.commandLine.hasSwitch('no-sandbox')`. */
  hasNoSandboxSwitch: boolean
  env: Readonly<Record<string, string | undefined>>
  /** File contents, or null when it can't be read. */
  readFile(path: string): string | null
  exists(path: string): boolean
  /** Run `unshare -Ur true`. */
  probeUnshare(): UsernsProbe
  /** Directory holding the marker file. */
  userDataDir: string
}

export function parseAppArmorProfile(raw: string | null): string | null {
  const v = raw?.trim().replace(/\0/g, '')
  if (!v) return null
  // "profile-name (enforce)", or "unconfined"
  const name = v.replace(/\s*\((enforce|complain|kill|unconfined|prompt)\)\s*$/, '')
  return name === 'unconfined' || name === '' ? null : name
}

export function gatherHostFacts(io: FactsIO): HostFacts {
  const isLinux = io.platform === 'linux'
  const restrictRaw = isLinux ? io.readFile(SYSCTL_RESTRICT_USERNS) : null
  let profileRaw: string | null = null
  if (isLinux) {
    for (const p of APPARMOR_CURRENT_PATHS) {
      profileRaw = io.readFile(p)
      if (profileRaw !== null) break
    }
  }
  const isPackaged = isLinux && io.isPackaged
  const markerPath = `${io.userDataDir}/${MARKER_FILE}`
  return {
    platform: io.platform,
    isPackaged,
    noSandboxSwitch: io.hasNoSandboxSwitch,
    env: io.env,
    restrictUserns: restrictRaw === null ? null : restrictRaw.trim(),
    appArmorProfile: parseAppArmorProfile(profileRaw),
    // Only probe when it can change the decision: the sandbox is off through the switch.
    usernsProbe: isPackaged && io.hasNoSandboxSwitch ? io.probeUnshare() : 'unknown',
    markerPresent: isPackaged && io.exists(markerPath),
    markerPath,
  }
}

// ---------------------------------------------------------------------------------------------------
// Dialog text and outcome

export type DialogChoice = 'quit' | 'this-time' | 'always'

export interface DialogContent {
  title: string
  message: string
  detail: string
  /** Quit first: it is the default and the cancel choice. */
  buttons: [string, string, string]
}

export const README_LINUX_URL = 'https://github.com/tunwinlat/muskeg-hub#linux-appimage-and-the-chromium-sandbox'

/** `t` for one language: the shape of `i18n.getFixedT(lng)`, kept narrow so tests can pass a stub. */
export type DialogTranslate = (key: string, vars?: Record<string, string>) => string

/**
 * The language for the dialog: the user's saved UI language when it is a supported one, else the OS
 * locale (`app.getLocale()`, e.g. `de`, `pt-BR`, `zh-CN`), else English. Only a language the app has a
 * locale file for is returned, so an odd value can never select a missing bundle.
 */
export function resolveDialogLanguage(persisted: string | null | undefined, osLocale: string | null | undefined): LanguageCode {
  const supported = SUPPORTED_LANGUAGE_CODES as readonly string[]
  if (persisted && supported.includes(persisted)) return persisted as LanguageCode
  const raw = (osLocale ?? '').replace(/_/g, '-').trim()
  if (raw) {
    const lower = raw.toLowerCase()
    const exact = supported.find((c) => c.toLowerCase() === lower)
    if (exact) return exact as LanguageCode
    // Chinese: the simplified-script locales map to the one Chinese bundle; zh-TW / zh-HK have none
    if (/^zh(-hans|-cn|-sg)?$/.test(lower) || lower.startsWith('zh-hans')) return 'zh-Hans' as LanguageCode
    const base = supported.find((c) => c.toLowerCase() === lower.split('-')[0])
    if (base) return base as LanguageCode
  }
  return 'en' as LanguageCode
}

/** A translator for the dialog. The shared i18n bundle is in memory, so this works before any window exists. */
export function dialogTranslator(language: string): DialogTranslate {
  setupI18n()
  const t = i18n.getFixedT(language)
  return (key, vars) => String(t(key, vars))
}

export function buildDialogContent(t: DialogTranslate = dialogTranslator('en')): DialogContent {
  return {
    title: t('dialog.linuxSandbox.title'),
    message: t('dialog.linuxSandbox.message'),
    detail: t('dialog.linuxSandbox.detail', { envVar: ENV_ELECTRON_DISABLE_SANDBOX, readmeUrl: README_LINUX_URL }),
    buttons: [t('dialog.linuxSandbox.quit'), t('dialog.linuxSandbox.thisTime'), t('dialog.linuxSandbox.always')],
  }
}

export interface PreflightDeps {
  /** Translator for the dialog text. Defaults to English; main passes the user's language. */
  translate?: DialogTranslate
  showDialog(content: DialogContent): DialogChoice
  writeMarker(): void
  /** Called once with how this process is starting, for the settings page. Not called when it quits. */
  recordStatus?(record: StartupSandboxRecord): void
  exit(code: number): void
  log: { info(msg: string): void; warn(msg: string): void }
  stderr(msg: string): void
}

export type PreflightOutcome = 'proceed' | 'proceed-unsandboxed' | 'quit'

/** Run the decision. Startup may carry on only for the 'proceed*' outcomes. */
export function applyDecision(decision: SandboxDecision, env: Readonly<Record<string, string | undefined>>, deps: PreflightDeps): PreflightOutcome {
  if (decision.action === 'proceed') {
    deps.recordStatus?.({ applicable: decision.code !== 'not-applicable', sandboxed: !decision.unsandboxed, code: decision.code })
    if (decision.unsandboxed) {
      deps.log.warn(`Chromium sandbox is off: ${decision.reason}`)
      return 'proceed-unsandboxed'
    }
    return 'proceed'
  }

  const content = buildDialogContent(deps.translate)
  // stderr and the log stay English: CI and bug reports grep them, whatever language the dialog is in
  const english = buildDialogContent()
  deps.log.warn('Chromium sandbox is off on a host that blocks it; asking the user.')
  deps.stderr(
    `${english.message} ${english.detail.split('\n\n')[0]}\n` +
      `Set ${ENV_ELECTRON_DISABLE_SANDBOX}=1 to run without it, or allow the app with an AppArmor profile (${README_LINUX_URL}).\n`,
  )

  // Test hook: 'quit' only. It can never select a continue path, so it is not a bypass.
  const choice: DialogChoice = env[ENV_TEST_DIALOG] === 'quit' ? 'quit' : deps.showDialog(content)

  if (choice === 'quit') {
    deps.log.warn('User chose to quit rather than run without the sandbox.')
    deps.exit(1)
    return 'quit'
  }
  if (choice === 'always') deps.writeMarker()
  deps.recordStatus?.({ applicable: true, sandboxed: false, code: choice === 'always' ? 'chose-always' : 'chose-this-time' })
  deps.log.warn(`User chose to run without the sandbox (${choice}).`)
  return 'proceed-unsandboxed'
}

// ---------------------------------------------------------------------------------------------------
// Settings: status and revoke (#117)

export interface StatusIO {
  platform: NodeJS.Platform
  /** The record the preflight made; null if it hasn't run (or didn't apply). */
  record: StartupSandboxRecord | null
  /** Marker path, computed by main from the user data directory. Never from the renderer. */
  markerPath: string
  exists(path: string): boolean
}

const NOT_APPLICABLE: LinuxSandboxStatus = { applicable: false, sandboxed: false, code: 'not-applicable', alwaysSaved: false }

export function getLinuxSandboxStatus(io: StatusIO): LinuxSandboxStatus {
  if (io.platform !== 'linux' || !io.record || !io.record.applicable) return { ...NOT_APPLICABLE }
  let alwaysSaved = false
  try {
    alwaysSaved = io.exists(io.markerPath)
  } catch {
    // unreadable directory: report not saved rather than fail the page
  }
  return { applicable: true, sandboxed: io.record.sandboxed, code: io.record.code, alwaysSaved }
}

export interface RevokeIO {
  platform: NodeJS.Platform
  record: StartupSandboxRecord | null
  markerPath: string
  /** Delete one file; throws like `unlinkSync` (an error with `code: 'ENOENT'` when it isn't there). */
  remove(path: string): void
  log: { info(msg: string): void; warn(msg: string): void }
}

/**
 * Delete the "always" marker so the next start asks again. The path is main's own; nothing here takes a
 * path from the caller. Revoking when nothing is saved is a no-op that succeeds. It never touches the
 * running process: the sandbox state of this start is fixed, so the change applies at the next launch.
 */
export function revokeAlwaysChoice(io: RevokeIO): RevokeResult {
  if (io.platform !== 'linux' || !io.record || !io.record.applicable) return { ok: false, removed: false }
  try {
    io.remove(io.markerPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { ok: true, removed: false }
    // The log names the file and the error code only: an OS error message and the full path both carry the home directory
    io.log.warn(`Could not remove the "always continue without the sandbox" choice (${MARKER_FILE}): ${(err as NodeJS.ErrnoException | null)?.code ?? 'unknown error'}`)
    return { ok: false, removed: false }
  }
  io.log.info(`Removed the "always continue without the sandbox" choice (${MARKER_FILE})`)
  return { ok: true, removed: true }
}
