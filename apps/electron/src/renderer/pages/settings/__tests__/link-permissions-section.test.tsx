import { beforeAll, describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, vars?: Record<string, string>) => vars ? `${key}|${vars.scheme}|${vars.server}` : key }) }))
mock.module('@/components/settings', () => ({
  SettingsCard: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  SettingsSection: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  SettingsRow: ({ label, description, children }: { label: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode }) => <div>{label}{description}{children}</div>,
}))
mock.module('@/components/ui/button', () => ({ Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...props}>{children}</button> }))

let rows: typeof import('../LinkPermissionsSettingsSection').LinkPermissionRows
let hasApi: typeof import('../LinkPermissionsSettingsSection').hasLinkPermissionsApi
beforeAll(async () => { ({ LinkPermissionRows: rows, hasLinkPermissionsApi: hasApi } = await import('../LinkPermissionsSettingsSection')) })

const entries = [
  { serverKey: 'local', serverLabel: null, scheme: 'editor' },
  { serverKey: 'remote', serverLabel: 'example.org', scheme: 'editor' },
]

describe('desktop link permission settings', () => {
  it('requires every desktop bridge method', () => {
    const api = { listAllowedLinkSchemes: async () => [], revokeAllowedLinkScheme: async () => [], clearAllowedLinkSchemes: async () => [] }
    expect(hasApi(undefined)).toBe(false)
    expect(hasApi({ listAllowedLinkSchemes: api.listAllowedLinkSchemes })).toBe(false)
    expect(hasApi(api)).toBe(true)
  })

  it('shows loading, empty, error and distinct server labels', () => {
    const render = (e: typeof entries | null, error = false, busy = false) => renderToStaticMarkup(React.createElement(rows, { entries: e, busy, error, onRemove: () => {}, onRemoveAll: () => {}, onRetry: () => {} }))
    expect(render(null)).toContain('role="status"')
    expect(render([])).toContain('settings.linkPermissions.empty')
    expect(render(null, true)).toContain('role="alert"')
    const html = render(entries, true, true)
    expect(html).toContain('settings.linkPermissions.localServer')
    expect(html).toContain('example.org')
    expect(html).toContain('settings.linkPermissions.removeLabel|editor|example.org')
    expect((html.match(/disabled=""/g) ?? []).length).toBe(4)
  })

  it('routes each action to its corresponding permission, clear, or retry callback', () => {
    const calls: unknown[] = []
    const tree = rows({ entries, busy: false, error: true, onRemove: entry => calls.push(entry), onRemoveAll: () => calls.push('all'), onRetry: () => calls.push('retry') })
    const buttons: Array<React.ReactElement<any>> = []
    const visit = (value: any) => {
      if (Array.isArray(value)) return value.forEach(visit)
      if (!React.isValidElement(value)) return
      const element = value as React.ReactElement<any>
      if (element.props.onClick) buttons.push(element)
      visit(element.props.children)
    }
    visit(tree)
    buttons.forEach(button => button.props.onClick())
    expect(calls).toEqual([entries[0], entries[1], 'all', 'retry'])
  })

  it('distinguishes the visible and accessible labels for the same scheme and host', () => {
    const sameHost = [
      { serverKey: 'server-a', serverLabel: 'example.org · a1b2c3', scheme: 'editor' },
      { serverKey: 'server-b', serverLabel: 'example.org · d4e5f6', scheme: 'editor' },
    ]
    const html = renderToStaticMarkup(React.createElement(rows, {
      entries: sameHost, busy: false, error: false, onRemove: () => {}, onRemoveAll: () => {}, onRetry: () => {},
    }))
    for (const entry of sameHost) {
      expect(html).toContain(`<bdi>${entry.serverLabel}</bdi>`)
      expect(html).toContain(`aria-label="settings.linkPermissions.removeLabel|editor|${entry.serverLabel}"`)
    }
  })
})
