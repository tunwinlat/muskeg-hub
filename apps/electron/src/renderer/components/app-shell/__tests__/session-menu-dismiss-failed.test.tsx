import { beforeAll, describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../../../packages/shared/src/i18n/locales/en.json'
import type { SessionMeta } from '@/atoms/sessions'

// Same stand-ins as session-menu-title-lock.test.tsx; the menu items also record their onClick so the
// test can press the one it finds in the markup.
const clicks: Array<(() => void) | undefined> = []
mock.module('@/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/components/ui/styled-dropdown', () => {
  const box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  return {
    DropdownMenuSub: box,
    StyledDropdownMenuItem: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => {
      clicks.push(onClick)
      return <button type="button" role="menuitem" data-click={clicks.length - 1}>{children}</button>
    },
    StyledDropdownMenuSeparator: () => <hr />,
    StyledDropdownMenuSubTrigger: box,
    StyledDropdownMenuSubContent: box,
  }
})
mock.module('@/hooks/useSessionMenuActions', () => ({
  useSessionMenuActions: () => ({
    share: () => {}, shareUnavailable: false, appliedLabelIds: new Set<string>(), refreshTitle: () => {},
    openInNewPanel: () => {}, showInFinder: () => {}, copyPath: () => {},
  }),
}))
mock.module('@/hooks/usePrivateSessionMove', () => ({ usePrivateSessionMove: () => ({ canMove: false, isPrivate: false, move: async () => {} }) }))
mock.module('@/components/messaging/MessagingSessionMenuItem', () => ({ MessagingSessionMenuItem: () => null }))
mock.module('@/components/crafty/SendCraftyHereMenuItem', () => ({ SendCraftyHereMenuItem: () => null }))

let SessionMenu: typeof import('../SessionMenu').SessionMenu
beforeAll(async () => { ;({ SessionMenu } = await import('../SessionMenu')) })

const noop = () => {}
const base = { id: 's', workspaceId: 'w', messageCount: 2 }
const failed = { ...base, lastMessageRole: 'error', lastErrorMessageId: 'e1' } as SessionMeta
const dismissed = { ...failed, failedDismissal: { errorMessageId: 'e1', dismissedAt: 1 } } as SessionMeta
const newError = { ...dismissed, lastErrorMessageId: 'e2' } as SessionMeta
const delegationFailed = { ...base, lastMessageRole: 'assistant', delegation: { kind: 'team', status: 'failed', title: 't', task: 't', startedAt: 1, updatedAt: 5 } } as SessionMeta
const fine = { ...base, lastMessageRole: 'assistant' } as SessionMeta

async function menu(item: SessionMeta, onDismissFailed?: () => void): Promise<string> {
  clicks.length = 0
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <SessionMenu
        item={item} sessionStatuses={[]} onDismissFailed={onDismissFailed}
        onRename={noop} onFlag={noop} onUnflag={noop} onArchive={noop} onUnarchive={noop} onMarkUnread={noop}
        onSessionStatusChange={noop} onOpenInNewWindow={noop} onDelete={noop}
      />
    </I18nextProvider>,
  )
}

describe('SessionMenu: Dismiss failed status', () => {
  it('is offered for a failed session (error as the last message, or a failed delegation)', async () => {
    expect(await menu(failed, noop)).toContain('>Dismiss failed status<')
    expect(await menu(delegationFailed, noop)).toContain('>Dismiss failed status<')
  })

  it('is offered again when a new error follows a dismissed one', async () => {
    expect(await menu(newError, noop)).toContain('>Dismiss failed status<')
  })

  it('is not offered once dismissed, when nothing failed, or when the host passes no handler', async () => {
    expect(await menu(dismissed, noop)).not.toContain('Dismiss failed status')
    expect(await menu(fine, noop)).not.toContain('Dismiss failed status')
    expect(await menu(failed)).not.toContain('Dismiss failed status')
  })

  it('pressing it calls the dismiss handler (which sends the dismissFailedStatus command)', async () => {
    let calls = 0
    const html = await menu(failed, () => { calls++ })
    const index = /data-click="(\d+)"[^>]*>(?:(?!<\/button>)[\s\S])*Dismiss failed status/.exec(html)?.[1]
    expect(index).toBeDefined()
    clicks[Number(index)]!()
    expect(calls).toBe(1)
  })
})
