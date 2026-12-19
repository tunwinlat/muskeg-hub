/**
 * Linux sandbox section of App settings (#117). The rows are a hook-light component rendered to static
 * markup; the two helpers that talk to main are called with fake APIs.
 */
import { beforeAll, describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { LinuxSandboxStatus } from '../../../../shared/linux-sandbox'

mock.module('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) => (vars?.envVar ? `${key}|${vars.envVar}` : key),
  }),
}))
mock.module('@/components/settings', () => ({
  SettingsCard: ({ children }: { children?: React.ReactNode }) => <section>{children}</section>,
  SettingsSection: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  SettingsRow: ({ label, description, children }: { label: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode }) => (
    <div data-row>
      <span data-label>{label}</span>
      <span data-desc>{description}</span>
      {children}
    </div>
  ),
}))
mock.module('@/components/ui/button', () => ({
  Button: (p: { children?: React.ReactNode; onClick?: () => void; disabled?: boolean }) => (
    <button type="button" disabled={p.disabled}>{p.children}</button>
  ),
}))
mock.module('@/lib/platform', () => ({ isLinux: true, isWebUI: false }))

let LinuxSandboxRows: typeof import('../LinuxSandboxSettingsSection').LinuxSandboxRows
let SANDBOX_REASON_KEYS: typeof import('../LinuxSandboxSettingsSection').SANDBOX_REASON_KEYS
let loadLinuxSandboxStatus: typeof import('../LinuxSandboxSettingsSection').loadLinuxSandboxStatus
let revokeLinuxSandboxChoice: typeof import('../LinuxSandboxSettingsSection').revokeLinuxSandboxChoice
beforeAll(async () => {
  ;({ LinuxSandboxRows, SANDBOX_REASON_KEYS, loadLinuxSandboxStatus, revokeLinuxSandboxChoice } = await import('../LinuxSandboxSettingsSection'))
})

const status = (over: Partial<LinuxSandboxStatus> = {}): LinuxSandboxStatus => ({
  applicable: true,
  sandboxed: false,
  code: 'always-saved',
  alwaysSaved: true,
  ...over,
})
const render = (s: LinuxSandboxStatus, outcome: 'revoked' | 'nothing-saved' | 'failed' | null = null, revoking = false) =>
  renderToStaticMarkup(<LinuxSandboxRows status={s} revoking={revoking} outcome={outcome} onRevoke={() => {}} />)

describe('LinuxSandboxRows', () => {
  it('shows "running without the sandbox", the reason, "saved" and a Revoke button', () => {
    const html = render(status())
    expect(html).toContain('settings.linuxSandbox.statusOff')
    expect(html).toContain('settings.linuxSandbox.reasonAlwaysSaved')
    expect(html).toContain('settings.linuxSandbox.alwaysSaved')
    expect(html).toContain('settings.linuxSandbox.revoke')
  })

  it('a sandboxed run says so and offers no Revoke when nothing is saved', () => {
    const html = render(status({ sandboxed: true, code: 'sandbox-enabled', alwaysSaved: false }))
    expect(html).toContain('settings.linuxSandbox.statusOn')
    expect(html).not.toContain('settings.linuxSandbox.statusOff')
    expect(html).toContain('settings.linuxSandbox.alwaysNotSaved')
    expect(html).not.toContain('settings.linuxSandbox.revoke<')
  })

  it('names the environment variable in its reason', () => {
    expect(render(status({ code: 'env-disabled', alwaysSaved: false }))).toContain('settings.linuxSandbox.reasonEnvDisabled|ELECTRON_DISABLE_SANDBOX')
  })

  it('disables Revoke while a revoke is in flight (no double submit)', () => {
    expect(render(status(), null, true)).toContain('disabled=""')
    expect(render(status(), null, false)).not.toContain('disabled=""')
  })

  it('tells the user the change applies at the next launch, or that it failed', () => {
    expect(render(status({ alwaysSaved: false }), 'revoked')).toContain('settings.linuxSandbox.revoked')
    expect(render(status({ alwaysSaved: false }), 'nothing-saved')).toContain('settings.linuxSandbox.revoked')
    const failed = render(status(), 'failed')
    expect(failed).toContain('settings.linuxSandbox.revokeFailed')
    expect(failed).not.toContain('>settings.linuxSandbox.revoked<')
    expect(render(status(), null)).not.toContain('role="status"')
  })

  it('every explained code has a static key (and "not applicable" has none)', () => {
    expect(SANDBOX_REASON_KEYS['not-applicable']).toBeNull()
    for (const [code, key] of Object.entries(SANDBOX_REASON_KEYS)) {
      if (code !== 'not-applicable') expect(key).toMatch(/^settings\.linuxSandbox\.reason[A-Za-z]+$/)
    }
  })
})

describe('loadLinuxSandboxStatus', () => {
  it('returns the status only when main says it applies', async () => {
    expect(await loadLinuxSandboxStatus({ getLinuxSandboxStatus: async () => status() })).toEqual(status())
    expect(await loadLinuxSandboxStatus({ getLinuxSandboxStatus: async () => status({ applicable: false }) })).toBeNull()
  })
  it('hides the section when the API is missing, main rejects or the answer is junk', async () => {
    expect(await loadLinuxSandboxStatus({})).toBeNull()
    expect(await loadLinuxSandboxStatus({ getLinuxSandboxStatus: async () => { throw new Error('Untrusted sender') } })).toBeNull()
    expect(await loadLinuxSandboxStatus({ getLinuxSandboxStatus: async () => null as never })).toBeNull()
    expect(await loadLinuxSandboxStatus({ getLinuxSandboxStatus: async () => ({ applicable: 'yes' }) as never })).toBeNull()
  })
  it('passes no argument to main', async () => {
    const seen: unknown[][] = []
    await loadLinuxSandboxStatus({ getLinuxSandboxStatus: async (...a: unknown[]) => (seen.push(a), status()) })
    expect(seen).toEqual([[]])
  })
})

describe('revokeLinuxSandboxChoice', () => {
  it('maps main\'s answer to an outcome', async () => {
    expect(await revokeLinuxSandboxChoice({ revokeLinuxSandboxAlways: async () => ({ ok: true, removed: true }) })).toBe('revoked')
    expect(await revokeLinuxSandboxChoice({ revokeLinuxSandboxAlways: async () => ({ ok: true, removed: false }) })).toBe('nothing-saved')
    expect(await revokeLinuxSandboxChoice({ revokeLinuxSandboxAlways: async () => ({ ok: false, removed: false }) })).toBe('failed')
  })
  it('never throws: a rejection, a missing API or junk is "failed"', async () => {
    expect(await revokeLinuxSandboxChoice({ revokeLinuxSandboxAlways: async () => { throw new Error('boom') } })).toBe('failed')
    expect(await revokeLinuxSandboxChoice({})).toBe('failed')
    expect(await revokeLinuxSandboxChoice({ revokeLinuxSandboxAlways: async () => undefined as never })).toBe('failed')
  })
  it('passes no argument to main', async () => {
    const seen: unknown[][] = []
    await revokeLinuxSandboxChoice({ revokeLinuxSandboxAlways: async (...a: unknown[]) => (seen.push(a), { ok: true, removed: true }) })
    expect(seen).toEqual([[]])
  })
})

describe('section source', () => {
  it('renders nothing outside the Linux desktop app and never builds a path or an IPC channel itself', async () => {
    const src = await Bun.file(new URL('../LinuxSandboxSettingsSection.tsx', import.meta.url)).text()
    expect(src).toContain('isLinux && !isWebUI')
    expect(src).not.toContain('ipcRenderer')
    expect(src).not.toContain('allow-no-sandbox')
  })
})
