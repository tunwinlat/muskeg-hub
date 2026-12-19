import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APPARMOR_CURRENT_PATHS,
  ENV_ELECTRON_DISABLE_SANDBOX,
  ENV_TEST_DIALOG,
  MARKER_FILE,
  SYSCTL_RESTRICT_USERNS,
  applyDecision,
  buildDialogContent,
  dialogTranslator,
  evaluateSandbox,
  gatherHostFacts,
  getLinuxSandboxStatus,
  namespaceSandboxUnavailable,
  parseAppArmorProfile,
  resolveDialogLanguage,
  revokeAlwaysChoice,
  type DialogChoice,
  type FactsIO,
  type HostFacts,
  type LinuxSandboxStatus,
  type PreflightDeps,
  type StartupSandboxRecord,
} from '../linux-sandbox'
import { SUPPORTED_LANGUAGE_CODES } from '@craft-agent/shared/i18n'

const facts = (over: Partial<HostFacts> = {}): HostFacts => ({
  platform: 'linux',
  isPackaged: true,
  noSandboxSwitch: false,
  env: {},
  restrictUserns: '0',
  appArmorProfile: null,
  usernsProbe: 'unknown',
  markerPresent: false,
  markerPath: '/home/u/.config/Muskeg Hub/allow-no-sandbox',
  ...over,
})
const FLAG = { noSandboxSwitch: true }

describe('evaluateSandbox', () => {
  it('does nothing off Linux or outside an AppImage', () => {
    expect(evaluateSandbox(facts({ platform: 'win32', restrictUserns: '1', ...FLAG })).action).toBe('proceed')
    expect(evaluateSandbox(facts({ platform: 'darwin', ...FLAG })).action).toBe('proceed')
    // dev and source runs are not packaged; they are never asked
    expect(evaluateSandbox(facts({ isPackaged: false, restrictUserns: '1', ...FLAG }))).toMatchObject({
      action: 'proceed',
      unsandboxed: false,
    })
  })

  it('sandbox on (no flag, no env): proceeds sandboxed, on any host', () => {
    for (const over of [{}, { restrictUserns: null }, { restrictUserns: '1' }, { restrictUserns: '1', appArmorProfile: 'muskeg-hub' }]) {
      expect(evaluateSandbox(facts(over))).toMatchObject({ action: 'proceed', unsandboxed: false })
    }
  })

  it('flag on a restricted host (what the stock AppRun injects on Ubuntu 24.04): prompts', () => {
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: '1', usernsProbe: 'fail' }))).toEqual({ action: 'prompt' })
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: '1' }))).toEqual({ action: 'prompt' })
  })

  it('flag where user namespaces are disabled outright (probe fails, no AppArmor sysctl): prompts', () => {
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: null, usernsProbe: 'fail' }))).toEqual({ action: 'prompt' })
  })

  it('F1: flag where the probe could not run (no `unshare`, or it timed out): prompts like a failed probe', () => {
    // AppRun's own probe exits 127 without `unshare` and injects the flag, so this host runs unsandboxed
    for (const restrictUserns of [null, '0', '1']) {
      expect(evaluateSandbox(facts({ ...FLAG, restrictUserns, usernsProbe: 'unknown' }))).toEqual({ action: 'prompt' })
    }
    // ...unless nobody injected anything the user can't answer for: the opt-ins still win
    expect(evaluateSandbox(facts({ ...FLAG, usernsProbe: 'unknown', markerPresent: true }))).toMatchObject({ action: 'proceed', unsandboxed: true })
    expect(evaluateSandbox(facts({ ...FLAG, usernsProbe: 'unknown', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } }))).toMatchObject({
      action: 'proceed',
      unsandboxed: true,
    })
  })

  it('F1: a passing probe is the only thing that makes a bare flag the user\'s own choice', () => {
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: null, usernsProbe: 'ok' }))).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('F3: a packaged build is asked, with or without APPIMAGE (an extracted AppImage run through its AppRun)', () => {
    const extracted = facts({ ...FLAG, restrictUserns: '1', usernsProbe: 'fail', env: {} })
    expect(evaluateSandbox(extracted)).toEqual({ action: 'prompt' })
    expect(evaluateSandbox({ ...extracted, env: { APPIMAGE: '/x/Muskeg-Hub-x86_64.AppImage' } })).toEqual({ action: 'prompt' })
  })

  it('F3: dev and source runs are never asked, whatever the host and the flag', () => {
    for (const over of [{ ...FLAG, restrictUserns: '1', usernsProbe: 'fail' as const }, { ...FLAG, usernsProbe: 'unknown' as const }]) {
      const f = facts({ ...over, isPackaged: false, env: { APPIMAGE: '/x/Muskeg-Hub-x86_64.AppImage' } })
      expect(evaluateSandbox(f)).toMatchObject({ action: 'proceed', unsandboxed: false })
    }
  })

  it('flag + ELECTRON_DISABLE_SANDBOX: proceeds unsandboxed without a prompt', () => {
    const f = facts({ ...FLAG, restrictUserns: '1', usernsProbe: 'fail', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } })
    expect(evaluateSandbox(f)).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('ELECTRON_DISABLE_SANDBOX without the flag (Electron honoured it natively): proceeds unsandboxed', () => {
    const f = facts({ restrictUserns: '1', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } })
    expect(evaluateSandbox(f)).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('flag + saved "always" marker: proceeds unsandboxed without a prompt', () => {
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: '1', markerPresent: true }))).toMatchObject({
      action: 'proceed',
      unsandboxed: true,
    })
  })

  it('a marker alone does not turn the sandbox off (the flag or the env still has to)', () => {
    expect(evaluateSandbox(facts({ markerPresent: true, restrictUserns: '1' }))).toMatchObject({ action: 'proceed', unsandboxed: false })
  })

  it('flag on a host that allows the sandbox: the user chose it; proceeds without a prompt', () => {
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: '0', usernsProbe: 'ok' }))).toMatchObject({ action: 'proceed', unsandboxed: true })
    // restricted by sysctl but confined by a profile that allows userns
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: '1', appArmorProfile: 'muskeg-hub', usernsProbe: 'ok' }))).toMatchObject({
      action: 'proceed',
      unsandboxed: true,
    })
  })

  it('any other env opt-in value counts the way Electron counts it: by presence', () => {
    for (const v of ['1', '0', '', 'true']) {
      const f = facts({ ...FLAG, restrictUserns: '1', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: v } })
      expect(evaluateSandbox(f).action).toBe('proceed')
    }
  })

  it('namespaceSandboxUnavailable', () => {
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '1', usernsProbe: 'ok' }))).toBe(true)
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '1', appArmorProfile: 'x', usernsProbe: 'ok' }))).toBe(false)
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '0', usernsProbe: 'ok' }))).toBe(false)
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '0', usernsProbe: 'fail' }))).toBe(true)
    // F1: a probe that could not run does not count as passing
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '0', usernsProbe: 'unknown' }))).toBe(true)
  })
})

describe('parseAppArmorProfile', () => {
  it('maps unconfined and unreadable values to null', () => {
    expect(parseAppArmorProfile(null)).toBeNull()
    expect(parseAppArmorProfile('')).toBeNull()
    expect(parseAppArmorProfile('unconfined\n')).toBeNull()
    expect(parseAppArmorProfile('unconfined (enforce)')).toBeNull()
  })
  it('returns the profile name without the mode', () => {
    expect(parseAppArmorProfile('muskeg-hub (enforce)\n')).toBe('muskeg-hub')
    expect(parseAppArmorProfile('/tmp/.mount_x/muskeg-hub (complain)')).toBe('/tmp/.mount_x/muskeg-hub')
    expect(parseAppArmorProfile('snap.foo.bar')).toBe('snap.foo.bar')
  })
})

describe('gatherHostFacts', () => {
  const io = (over: Partial<FactsIO> & { files?: Record<string, string> } = {}): FactsIO & { probes: number } => {
    const files = over.files ?? {}
    const state = { probes: 0 }
    return {
      platform: 'linux',
      isPackaged: true,
      hasNoSandboxSwitch: false,
      env: {},
      readFile: (p) => (p in files ? files[p]! : null),
      exists: (p) => p in files,
      probeUnshare: () => {
        state.probes++
        return 'fail'
      },
      userDataDir: '/home/u/.config/Muskeg Hub',
      ...over,
      get probes() {
        return state.probes
      },
    }
  }

  it('reads the sysctl and the AppArmor profile, preferring the apparmor attr path', () => {
    const f = gatherHostFacts(io({ files: { [SYSCTL_RESTRICT_USERNS]: '1\n', [APPARMOR_CURRENT_PATHS[0]]: 'muskeg-hub (enforce)\n' } }))
    expect(f).toMatchObject({ isPackaged: true, restrictUserns: '1', appArmorProfile: 'muskeg-hub', markerPresent: false })
  })

  it('falls back to /proc/self/attr/current; absent sysctl is null', () => {
    const f = gatherHostFacts(io({ files: { [APPARMOR_CURRENT_PATHS[1]]: 'unconfined\n' } }))
    expect(f.appArmorProfile).toBeNull()
    expect(f.restrictUserns).toBeNull()
  })

  it('finds the marker in the user data directory and reports its full path', () => {
    const path = `/home/u/.config/Muskeg Hub/${MARKER_FILE}`
    const f = gatherHostFacts(io({ files: { [path]: '1' } }))
    expect(f).toMatchObject({ markerPresent: true, markerPath: path })
    // a pre-rebrand install keeps its data folder
    const legacy = gatherHostFacts(io({ userDataDir: '/home/u/.config/Craft Agents' }))
    expect(legacy.markerPath).toBe(`/home/u/.config/Craft Agents/${MARKER_FILE}`)
  })

  it('the saved-choice decision names the marker path (it ends up in the log)', () => {
    const f = gatherHostFacts(io({ hasNoSandboxSwitch: true, files: { [`/home/u/.config/Muskeg Hub/${MARKER_FILE}`]: '1' } }))
    const d = evaluateSandbox(f)
    expect(d).toMatchObject({ action: 'proceed', unsandboxed: true })
    expect(d.action === 'proceed' && d.reason).toContain('/home/u/.config/Muskeg Hub/allow-no-sandbox')
  })

  it('probes unshare only when the sandbox switch is present', () => {
    const none = io()
    expect(gatherHostFacts(none).usernsProbe).toBe('unknown')
    expect(none.probes).toBe(0)
    const flagged = io({ hasNoSandboxSwitch: true })
    expect(gatherHostFacts(flagged).usernsProbe).toBe('fail')
    expect(flagged.probes).toBe(1)
  })

  it('F2: the switch comes from Chromium\'s own parser, so --no-sandbox=1 and -no-sandbox count', () => {
    // app.commandLine.hasSwitch is true for all spellings; the module trusts it and never matches strings
    expect(evaluateSandbox(facts({ noSandboxSwitch: true, restrictUserns: '1', usernsProbe: 'fail' }))).toEqual({ action: 'prompt' })
    expect(gatherHostFacts(io({ hasNoSandboxSwitch: true })).noSandboxSwitch).toBe(true)
    expect(gatherHostFacts(io({ hasNoSandboxSwitch: false })).noSandboxSwitch).toBe(false)
  })

  it('F2: the env opt-in is checked before the switch', () => {
    const f = facts({ noSandboxSwitch: true, usernsProbe: 'fail', restrictUserns: '1', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '' } })
    expect(evaluateSandbox(f)).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('F3: packaged without APPIMAGE is checked; not packaged, or not Linux, is inert', () => {
    expect(gatherHostFacts(io({ env: {}, hasNoSandboxSwitch: true })).isPackaged).toBe(true)
    const dev = gatherHostFacts(io({ isPackaged: false, hasNoSandboxSwitch: true }))
    expect(dev).toMatchObject({ isPackaged: false, usernsProbe: 'unknown', markerPresent: false })
    expect(evaluateSandbox(dev).action).toBe('proceed')
    const win = gatherHostFacts(io({ platform: 'win32', files: { [SYSCTL_RESTRICT_USERNS]: '1' } }))
    expect(win).toMatchObject({ isPackaged: false, restrictUserns: null })
  })
})

describe('applyDecision', () => {
  const run = (over: Partial<HostFacts>, choice: DialogChoice = 'quit') => {
    const calls = { dialog: 0, marker: 0, exit: [] as number[], stderr: '' }
    const f = facts(over)
    const deps: PreflightDeps = {
      showDialog: () => {
        calls.dialog++
        return choice
      },
      writeMarker: () => void calls.marker++,
      exit: (c) => void calls.exit.push(c),
      log: { info: () => {}, warn: () => {} },
      stderr: (m) => void (calls.stderr += m),
    }
    const outcome = applyDecision(evaluateSandbox(f), f.env, deps)
    return { outcome, calls }
  }
  const restricted = { ...FLAG, restrictUserns: '1', usernsProbe: 'fail' as const }

  it('proceeds without a dialog where nothing is wrong', () => {
    const { outcome, calls } = run({})
    expect(outcome).toBe('proceed')
    expect(calls).toMatchObject({ dialog: 0, exit: [], marker: 0 })
  })

  it('restricted host, flag on: Quit exits 1, writes nothing, tells stderr how to fix it', () => {
    const { outcome, calls } = run(restricted, 'quit')
    expect(outcome).toBe('quit')
    expect(calls).toMatchObject({ dialog: 1, marker: 0, exit: [1] })
    expect(calls.stderr).toContain(ENV_ELECTRON_DISABLE_SANDBOX)
    expect(calls.stderr).toContain('AppArmor')
  })

  it('"this time" carries on, saves nothing', () => {
    const { outcome, calls } = run(restricted, 'this-time')
    expect(outcome).toBe('proceed-unsandboxed')
    expect(calls).toMatchObject({ marker: 0, exit: [] })
  })

  it('"always" saves the marker and carries on; the next start asks nothing', () => {
    const first = run(restricted, 'always')
    expect(first.outcome).toBe('proceed-unsandboxed')
    expect(first.calls).toMatchObject({ marker: 1, exit: [] })
    const next = run({ ...restricted, markerPresent: true }, 'quit')
    expect(next.outcome).toBe('proceed-unsandboxed')
    expect(next.calls).toMatchObject({ dialog: 0, exit: [] })
  })

  it('an explicit opt-in never shows a dialog', () => {
    const { outcome, calls } = run({ ...restricted, env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } }, 'quit')
    expect(outcome).toBe('proceed-unsandboxed')
    expect(calls.dialog).toBe(0)
  })

  describe(`${ENV_TEST_DIALOG} (test hook)`, () => {
    it('quit: skips the dialog and quits, whatever the dialog would have said', () => {
      const { outcome, calls } = run({ ...restricted, env: { [ENV_TEST_DIALOG]: 'quit' } }, 'always')
      expect(outcome).toBe('quit')
      expect(calls).toMatchObject({ dialog: 0, marker: 0, exit: [1] })
    })

    it('any other value is ignored: the real dialog runs, and the hook never opts in', () => {
      for (const v of ['always', 'this-time', 'continue', '1', 'true', 'QUIT']) {
        const { outcome, calls } = run({ ...restricted, env: { [ENV_TEST_DIALOG]: v } }, 'quit')
        expect(outcome).toBe('quit')
        expect(calls.dialog).toBe(1)
      }
    })

    it('does not make a restricted host proceed on its own', () => {
      const f = facts({ ...restricted, env: { [ENV_TEST_DIALOG]: 'quit' } })
      expect(evaluateSandbox(f).action).toBe('prompt')
    })

    it('has no effect where there is nothing to ask', () => {
      const { outcome, calls } = run({ env: { [ENV_TEST_DIALOG]: 'quit' } })
      expect(outcome).toBe('proceed')
      expect(calls.exit).toEqual([])
    })
  })
})

describe('buildDialogContent', () => {
  it('offers Quit first (the default) and names the fixes', () => {
    const c = buildDialogContent()
    expect(c.buttons[0]).toBe('Quit')
    expect(c.buttons).toHaveLength(3)
    expect(c.detail).toContain('AppArmor')
    expect(c.detail).toContain(ENV_ELECTRON_DISABLE_SANDBOX)
  })
})

describe('decision codes (#117)', () => {
  it('each proceed branch carries the code Settings explains it with', () => {
    expect(evaluateSandbox(facts({ platform: 'darwin' }))).toMatchObject({ code: 'not-applicable', unsandboxed: false })
    expect(evaluateSandbox(facts({ isPackaged: false }))).toMatchObject({ code: 'not-applicable' })
    expect(evaluateSandbox(facts())).toMatchObject({ code: 'sandbox-enabled', unsandboxed: false })
    expect(evaluateSandbox(facts({ env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } }))).toMatchObject({ code: 'env-disabled', unsandboxed: true })
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: '1', markerPresent: true }))).toMatchObject({ code: 'always-saved', unsandboxed: true })
    expect(evaluateSandbox(facts({ ...FLAG, restrictUserns: '0', usernsProbe: 'ok' }))).toMatchObject({ code: 'flag-allowed-host', unsandboxed: true })
  })
})

describe('applyDecision records how the process started (#117)', () => {
  const record = (over: Partial<HostFacts>, choice: DialogChoice = 'quit') => {
    const recorded: StartupSandboxRecord[] = []
    const f = facts(over)
    const deps: PreflightDeps = {
      recordStatus: (r) => void recorded.push(r),
      showDialog: () => choice,
      writeMarker: () => {},
      exit: () => {},
      log: { info: () => {}, warn: () => {} },
      stderr: () => {},
    }
    applyDecision(evaluateSandbox(f), f.env, deps)
    return recorded
  }
  const restricted = { ...FLAG, restrictUserns: '1', usernsProbe: 'fail' as const }

  it('sandboxed start', () => {
    expect(record({})).toEqual([{ applicable: true, sandboxed: true, code: 'sandbox-enabled' }])
  })
  it('a start where the preflight does not apply is recorded as not applicable', () => {
    expect(record({ platform: 'darwin' })).toEqual([{ applicable: false, sandboxed: true, code: 'not-applicable' }])
  })
  it('saved choice', () => {
    expect(record({ ...restricted, markerPresent: true })).toEqual([{ applicable: true, sandboxed: false, code: 'always-saved' }])
  })
  it('"this time" and "always" from the dialog', () => {
    expect(record(restricted, 'this-time')).toEqual([{ applicable: true, sandboxed: false, code: 'chose-this-time' }])
    expect(record(restricted, 'always')).toEqual([{ applicable: true, sandboxed: false, code: 'chose-always' }])
  })
  it('records nothing when the user quits', () => {
    expect(record(restricted, 'quit')).toEqual([])
  })
})

describe('getLinuxSandboxStatus', () => {
  const rec: StartupSandboxRecord = { applicable: true, sandboxed: false, code: 'always-saved' }
  const status = (over: Partial<Parameters<typeof getLinuxSandboxStatus>[0]> = {}) =>
    getLinuxSandboxStatus({ platform: 'linux', record: rec, markerPath: '/path/to/allow-no-sandbox', exists: () => true, ...over })

  it('reports the startup record and whether the marker is saved right now', () => {
    expect(status()).toEqual({ applicable: true, sandboxed: false, code: 'always-saved', alwaysSaved: true })
    expect(status({ exists: () => false })).toMatchObject({ alwaysSaved: false, sandboxed: false })
  })
  it('looks only at the path main gave it', () => {
    const seen: string[] = []
    status({ exists: (p) => (seen.push(p), true) })
    expect(seen).toEqual(['/path/to/allow-no-sandbox'])
  })
  it('exposes nothing off Linux, before the preflight ran, or where it did not apply', () => {
    const none: LinuxSandboxStatus = { applicable: false, sandboxed: false, code: 'not-applicable', alwaysSaved: false }
    for (const platform of ['darwin', 'win32'] as const) expect(status({ platform })).toEqual(none)
    expect(status({ record: null })).toEqual(none)
    expect(status({ record: { applicable: false, sandboxed: true, code: 'not-applicable' } })).toEqual(none)
  })
  it('does not touch the file system when it does not apply', () => {
    let touched = 0
    status({ platform: 'darwin', exists: () => (touched++, true) })
    expect(touched).toBe(0)
  })
  it('an unreadable directory reads as "not saved", not an error', () => {
    expect(status({ exists: () => { throw new Error('EACCES') } }).alwaysSaved).toBe(false)
  })
  it('the result has a fixed shape: no path, no environment', () => {
    expect(Object.keys(status()).sort()).toEqual(['alwaysSaved', 'applicable', 'code', 'sandboxed'])
  })
})

describe('revokeAlwaysChoice', () => {
  const rec: StartupSandboxRecord = { applicable: true, sandboxed: false, code: 'always-saved' }
  const run = (over: Partial<Parameters<typeof revokeAlwaysChoice>[0]> = {}) => {
    const removed: string[] = []
    const logs: string[] = []
    const result = revokeAlwaysChoice({
      platform: 'linux',
      record: rec,
      markerPath: '/path/to/allow-no-sandbox',
      remove: (p) => void removed.push(p),
      log: { info: (m) => void logs.push(`info ${m}`), warn: (m) => void logs.push(`warn ${m}`) },
      ...over,
    })
    return { result, removed, logs }
  }

  it("removes the marker at main's own path", () => {
    const { result, removed } = run()
    expect(result).toEqual({ ok: true, removed: true })
    expect(removed).toEqual(['/path/to/allow-no-sandbox'])
  })
  it('with nothing saved it is a no-op that succeeds', () => {
    const { result, logs } = run({ remove: () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }) } })
    expect(result).toEqual({ ok: true, removed: false })
    expect(logs).toEqual([])
  })
  it('a failed delete is reported, not thrown', () => {
    const { result, logs } = run({ remove: () => { throw Object.assign(new Error('read-only'), { code: 'EROFS' }) } })
    expect(result).toEqual({ ok: false, removed: false })
    expect(logs[0]).toContain('warn')
  })
  it('refuses off Linux and where the preflight did not apply, without touching anything', () => {
    for (const over of [
      { platform: 'darwin' as const },
      { platform: 'win32' as const },
      { record: null },
      { record: { applicable: false, sandboxed: true, code: 'not-applicable' as const } },
    ]) {
      const { result, removed } = run(over)
      expect(result).toEqual({ ok: false, removed: false })
      expect(removed).toEqual([])
    }
  })
  it('revoking twice: the second is a no-op', () => {
    let present = true
    const remove = () => {
      if (!present) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
      present = false
    }
    expect(run({ remove }).result).toEqual({ ok: true, removed: true })
    expect(run({ remove }).result).toEqual({ ok: true, removed: false })
  })
})

describe('dialog language (#117)', () => {
  it('uses the saved UI language when it is supported', () => {
    expect(resolveDialogLanguage('de', 'ja-JP')).toBe('de')
    expect(resolveDialogLanguage('zh-Hans', 'en-US')).toBe('zh-Hans')
  })
  it('falls back to the OS locale', () => {
    expect(resolveDialogLanguage(undefined, 'de-DE')).toBe('de')
    expect(resolveDialogLanguage(null, 'es_MX')).toBe('es')
    expect(resolveDialogLanguage(undefined, 'ja')).toBe('ja')
    expect(resolveDialogLanguage(undefined, 'pl-PL')).toBe('pl')
  })
  it('maps simplified Chinese locales to zh-Hans', () => {
    for (const l of ['zh', 'zh-CN', 'zh-SG', 'zh-Hans', 'zh-Hans-CN', 'zh_CN']) expect(resolveDialogLanguage(undefined, l)).toBe('zh-Hans')
  })
  it('ends in English for anything unsupported or odd', () => {
    for (const l of [undefined, null, '', 'fr-FR', 'zh-TW', 'xx', '../../etc/passwd', 'constructor']) {
      expect(resolveDialogLanguage(undefined, l)).toBe('en')
    }
    expect(resolveDialogLanguage('not-a-language', 'fr')).toBe('en')
    expect(resolveDialogLanguage('__proto__', undefined)).toBe('en')
  })

  it('every locale has every dialog string, and each keeps the placeholders and the brand', () => {
    for (const code of SUPPORTED_LANGUAGE_CODES) {
      const c = buildDialogContent(dialogTranslator(code))
      for (const text of [c.title, c.message, c.detail, ...c.buttons]) {
        expect(text.length).toBeGreaterThan(0)
        expect(text).not.toContain('dialog.linuxSandbox') // a missing key renders as itself
      }
      expect(c.title).toContain('Muskeg Hub')
      expect(c.message).toContain('Muskeg Hub')
      expect(c.detail).toContain('AppArmor')
      expect(c.detail).toContain(`${ENV_ELECTRON_DISABLE_SANDBOX}=1`)
      expect(c.detail).toContain('https://github.com/tunwinlat/muskeg-hub#linux-appimage-and-the-chromium-sandbox')
      expect(c.detail).not.toContain('{{')
      expect(new Set(c.buttons).size).toBe(3)
    }
  })
  it('is really translated, not English in every language', () => {
    const en = buildDialogContent(dialogTranslator('en'))
    const de = buildDialogContent(dialogTranslator('de'))
    expect(de.buttons[0]).not.toBe(en.buttons[0])
    expect(de.detail).not.toBe(en.detail)
  })
  it('the English text is unchanged (CI looks for it on screen and on stderr)', () => {
    const c = buildDialogContent(dialogTranslator('en'))
    expect(c.title).toBe('Muskeg Hub cannot use its security sandbox')
    expect(c.message).toBe('Muskeg Hub cannot use its security sandbox on this computer.')
    expect(c.buttons).toEqual(['Quit', 'Continue without the sandbox this time', 'Always continue without the sandbox'])
  })
  it('stderr stays English whatever language the dialog is in', () => {
    let stderr = ''
    let shown = ''
    const f = facts({ ...FLAG, restrictUserns: '1', usernsProbe: 'fail' })
    applyDecision(evaluateSandbox(f), f.env, {
      translate: dialogTranslator('de'),
      showDialog: (c) => { shown = c.title; return 'quit' },
      writeMarker: () => {},
      exit: () => {},
      log: { info: () => {}, warn: () => {} },
      stderr: (m) => void (stderr += m),
    })
    expect(shown).toBe(buildDialogContent(dialogTranslator('de')).title)
    expect(stderr).toContain('Muskeg Hub cannot use its security sandbox')
    expect(stderr).not.toContain(shown)
  })
})

describe('revokeAlwaysChoice on a real disk', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sandbox-revoke-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const rec: StartupSandboxRecord = { applicable: true, sandboxed: false, code: 'always-saved' }
  const revoke = (markerPath: string) => {
    const logs: string[] = []
    const result = revokeAlwaysChoice({
      platform: 'linux',
      record: rec,
      markerPath,
      remove: unlinkSync,
      log: { info: (m) => void logs.push(m), warn: (m) => void logs.push(m) },
    })
    return { result, logs }
  }

  it('deletes a plain marker file, and a second revoke is a no-op', () => {
    const marker = join(dir, MARKER_FILE)
    writeFileSync(marker, 'x')
    expect(revoke(marker).result).toEqual({ ok: true, removed: true })
    expect(existsSync(marker)).toBe(false)
    expect(revoke(marker).result).toEqual({ ok: true, removed: false })
  })

  it('a missing marker in a missing folder is a no-op too', () => {
    expect(revoke(join(dir, 'nope', MARKER_FILE)).result).toEqual({ ok: true, removed: false })
  })

  it('a symlink at the marker path: the link is removed and the target is left intact', () => {
    const target = join(dir, 'precious.txt')
    writeFileSync(target, 'keep me')
    const marker = join(dir, MARKER_FILE)
    symlinkSync(target, marker)
    expect(revoke(marker).result).toEqual({ ok: true, removed: true })
    expect(lstatSync(dir).isDirectory()).toBe(true)
    expect(existsSync(marker)).toBe(false)
    expect(readFileSync(target, 'utf8')).toBe('keep me')
  })

  it('a dangling symlink is removed as well', () => {
    const marker = join(dir, MARKER_FILE)
    symlinkSync(join(dir, 'gone'), marker)
    expect(revoke(marker).result).toEqual({ ok: true, removed: true })
    expect(() => lstatSync(marker)).toThrow()
  })

  it('a directory at the marker path: refused, and nothing inside it is deleted', () => {
    const marker = join(dir, MARKER_FILE)
    mkdirSync(marker)
    const inner = join(marker, 'child.txt')
    writeFileSync(inner, 'still here')
    const { result } = revoke(marker)
    expect(result).toEqual({ ok: false, removed: false })
    expect(lstatSync(marker).isDirectory()).toBe(true)
    expect(readFileSync(inner, 'utf8')).toBe('still here')
  })

  it('the log names the marker file and the error code, not the folder it lives in', () => {
    const marker = join(dir, MARKER_FILE)
    writeFileSync(marker, 'x')
    const removed = revoke(marker)
    expect(removed.logs.join('\n')).toContain(MARKER_FILE)
    expect(removed.logs.join('\n')).not.toContain(dir)

    mkdirSync(marker)
    const refused = revoke(marker)
    expect(refused.logs.join('\n')).toContain(MARKER_FILE)
    expect(refused.logs.join('\n')).not.toContain(dir)
  })
})
