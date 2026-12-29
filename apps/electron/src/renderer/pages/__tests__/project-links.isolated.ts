import { describe, expect, it, mock } from 'bun:test'
import { createElement, type ButtonHTMLAttributes } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
// The shared button barrel pulls in Vite's PDF worker URL when imported under Bun.
mock.module('@/components/ui/button', () => ({
  Button: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => createElement('button', props, children),
}))
const { ProjectLinksSection, linkErrorKind } = await import('../ProjectLinksSection')

describe('project links', () => {
  it('shows loading and disables refresh before the first read', async () => {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en } } })
    const html = renderToStaticMarkup(
      createElement(I18nextProvider, {
        i18n,
        children: createElement(ProjectLinksSection, { workspaceId: 'workspace', projectId: 'project', api: {} }),
      }),
    )
    expect(html).toContain(en['projectLinks.title'])
    expect(html).toContain(en['projectLinks.description'])
    expect(html).toContain('role="status"')
    expect(html).toContain('disabled')
  })

  it('maps only established server codes to user-facing errors', () => {
    expect(linkErrorKind({ code: 'PROJECT_LINK_BUSY' })).toBe('busy')
    expect(linkErrorKind({ code: 'PROJECT_LINK_UNAVAILABLE' })).toBe('unavailable')
    expect(linkErrorKind({ code: 'CHANNEL_NOT_FOUND' })).toBe('unavailable')
    expect(linkErrorKind({ code: 'PROJECT_LINK_INVALID' })).toBe('invalid')
    expect(linkErrorKind(new Error('PROJECT_LINK_BUSY'))).toBe('unknown')
  })
})
