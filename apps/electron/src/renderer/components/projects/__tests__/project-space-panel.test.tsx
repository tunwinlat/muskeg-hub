/**
 * Component-level checks of ProjectSpacePanel (the orchestration space MainContentPanel mounts) and of the
 * mode switch around it. The real command bar, strip, ledger and banner render; only the things that need
 * a live app are replaced: ChatPage (records the `variant` it is given), the Map, the drawer, the
 * app-shell context, the mode hook and the Radix menus.
 *
 * The gate itself (`project.mode === 'orchestration'` in MainContentPanel / AppShell) is one conditional in
 * two huge components that cannot be mounted here; the mode-switch test drives the same selectors those
 * components call (`isOrchestrationProject`, `selectProjectListSessions`, `orchestratorTitleFor`) and
 * renders the panel and the list-header menu for each mode.
 */
import { beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../../../packages/shared/src/i18n/locales/en.json'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import type { SessionMeta } from '@/atoms/sessions'

const chatPageCalls: Array<{ sessionId: string; variant?: string }> = []
let pending = new Map<string, unknown[]>()

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('@/context/AppShellContext', () => ({
  useAppShellContext: () => ({
    isCompactMode: false, leadingAction: undefined, rightSidebarButton: undefined,
    activeWorkspaceId: 'w', pendingPermissions: pending,
  }),
}))
mock.module('@/pages', () => ({
  ChatPage: (p: { sessionId: string; variant?: string }) => {
    chatPageCalls.push({ sessionId: p.sessionId, variant: p.variant })
    return <div data-testid="chat-page" data-variant={p.variant ?? 'session'} data-session={p.sessionId} />
  },
}))
mock.module('@/components/ui/styled-dropdown', () => {
  const passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  return {
    DropdownMenu: passthrough,
    DropdownMenuTrigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    DropdownMenuSub: passthrough,
    StyledDropdownMenuContent: ({ children }: { children?: React.ReactNode }) => <div role="menu">{children}</div>,
    StyledDropdownMenuItem: ({ children, disabled }: { children?: React.ReactNode; disabled?: boolean }) =>
      <button type="button" role="menuitem" disabled={disabled}>{children}</button>,
    StyledDropdownMenuSeparator: () => <hr />,
    StyledDropdownMenuSubTrigger: passthrough,
    StyledDropdownMenuSubContent: passthrough,
  }
})
mock.module('@/hooks/useProjectMode', () => ({
  useProjectMode: () => ({ busy: false, setMode: async () => true, startOrchestrator: async () => true, startFresh: async () => true }),
}))

let ProjectSpacePanel: typeof import('../ProjectSpacePanel').ProjectSpacePanel
let ProjectListModeMenu: typeof import('../ProjectListModeMenu').ProjectListModeMenu
let TooltipProvider: typeof import('@craft-agent/ui').TooltipProvider
let sessionMetaMapAtom: typeof import('@/atoms/sessions').sessionMetaMapAtom
let projectSpace: typeof import('@/utils/project-space')
beforeAll(async () => {
  ;({ TooltipProvider } = await import('@craft-agent/ui'))
  ;({ ProjectSpacePanel } = await import('../ProjectSpacePanel'))
  ;({ ProjectListModeMenu } = await import('../ProjectListModeMenu'))
  ;({ sessionMetaMapAtom } = await import('@/atoms/sessions'))
  projectSpace = await import('@/utils/project-space')
})
beforeEach(() => {
  chatPageCalls.length = 0
  pending = new Map()
})

const meta = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', projectId: 'p1', ...extra })
const project = (extra: Partial<ProjectConfig> = {}): ProjectConfig =>
  ({ id: 'p1', slug: 'acme', name: 'Acme Website', mode: 'orchestration', orchestratorSessionId: 'orch', workingDirectory: '/src/acme', ...extra }) as ProjectConfig

async function renderPanel(p: ProjectConfig, sessions: SessionMeta[], sessionId?: string): Promise<string> {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
  const store = createStore()
  store.set(sessionMetaMapAtom, new Map(sessions.map(s => [s.id, s])))
  return renderToStaticMarkup(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <TooltipProvider><ProjectSpacePanel project={p} sessionId={sessionId} /></TooltipProvider>
      </I18nextProvider>
    </Provider>,
  )
}

const ORCH = meta('orch', { name: 'Acme Website · Orchestrator', messageCount: 3, lastMessageRole: 'assistant' })
const qa = meta('s-qa', { name: 'Frontend QA', parentSessionId: 'orch', team: { teamSlug: 'qa', profileId: 'lead' } } as Partial<SessionMeta>)

describe('ProjectSpacePanel (orchestration mode)', () => {
  it('A1/A4: one command bar, no session header; the chat is the orchestrator variant of ChatPage', async () => {
    const html = await renderPanel(project(), [ORCH])
    expect((html.match(/<h1/g) ?? []).length).toBe(1)
    expect(html).toContain('>Acme Website</h1>')
    expect(html).toContain('>Orchestrator</span>')
    expect(html).toContain('data-variant="orchestrator"')
    expect(html).toContain('data-session="orch"')
    expect(html).not.toContain('data-variant="session"')
    expect(html).not.toMatch(/Rename/)
    // strip + ledger line are mounted under the bar on the chat view
    expect(html).toContain('aria-label="Active teams"')
    expect(html).toContain('No teams working')
  })

  it('A16: no (or archived) orchestrator: command bar with Chat | Map disabled and the Start orchestrator empty state', async () => {
    // No orchestrator named at all, or one that is loaded but archived (the server may replace it).
    const cases: [ProjectConfig, SessionMeta[]][] = [
      [project({ orchestratorSessionId: undefined }), []],
      [project(), [{ ...ORCH, isArchived: true }]],
    ]
    for (const [p, sessions] of cases) {
      const html = await renderPanel(p, sessions)
      expect(html).toContain('>Acme Website</h1>')
      expect(html).toContain('Start orchestrator')
      expect(html).not.toContain('role="alert"')
      expect((html.match(/aria-pressed="false" disabled=""/g) ?? []).length).toBe(2)
      expect(html).not.toContain('data-testid="chat-page"')
      expect(html).not.toContain('aria-label="Active teams"')
    }
  })

  it('lost orchestrator: the project names one that is not loaded, so an alert offers a new one instead of Start orchestrator', async () => {
    const html = await renderPanel(project(), [])
    expect(html).toContain('>Acme Website</h1>')
    expect(html).toContain('role="alert"')
    expect(html).toContain('couldn’t be loaded')
    expect(html).toContain('Start a new orchestrator')
    expect(html).not.toContain('>Start orchestrator<')
    expect(html).not.toContain('data-testid="chat-page"')
  })

  it('lost orchestrator with a team session open: a compact alert above the team chat', async () => {
    const html = await renderPanel(project(), [qa], 's-qa')
    expect(html).toContain('role="alert"')
    expect(html).toContain('Start a new orchestrator')
    expect(html).toContain('data-session="s-qa"')
  })

  it('S9: a private orchestrator is treated as no orchestrator', async () => {
    const html = await renderPanel(project(), [{ ...ORCH, isPrivate: true }])
    expect(html).toContain('Start orchestrator')
    expect(html).not.toContain('data-testid="chat-page"')
  })

  it('S9: a private team session never reaches the needs-input banner or the strip, even with a pending prompt', async () => {
    const priv = { ...qa, id: 's-priv', isPrivate: true }
    pending = new Map([['s-priv', [{}]]])
    const html = await renderPanel(project(), [ORCH, priv])
    expect(html).not.toContain('needs your input')
    expect(html).not.toContain('Frontend QA')
    expect(html).toContain('No teams working')
  })

  it('needs-input: a blocked hidden team session shows in the banner; the banner clears when the prompt is answered', async () => {
    pending = new Map([['s-qa', [{}]]])
    const blocked = await renderPanel(project(), [ORCH, qa])
    expect(blocked).toContain('role="status"')
    expect(blocked).toContain('1 team session needs your input')
    expect(blocked).toContain('Open: Frontend QA')

    pending = new Map([['s-qa', []]])
    const cleared = await renderPanel(project(), [ORCH, qa])
    expect(cleared).not.toContain('needs your input')
    expect(cleared).not.toContain('Open: Frontend QA')

    // an archived or other-project session never counts
    pending = new Map([['s-qa', [{}]], ['s-other', [{}]]])
    const noise = await renderPanel(project(), [ORCH, { ...qa, isArchived: true }, meta('s-other', { projectId: 'p2' })])
    expect(noise).not.toContain('needs your input')
  })

  it('a team session open below keeps its own session chrome and offers Back to orchestrator', async () => {
    const html = await renderPanel(project(), [ORCH, qa], 's-qa')
    expect(html).toContain('data-variant="session"')
    expect(html).toContain('data-session="s-qa"')
    expect(html).toContain('Back to orchestrator')
    expect(html).not.toContain('data-variant="orchestrator"')
  })
})

describe('mode switch (A10/A11): orchestration → standard → orchestration', () => {
  const sessions = [ORCH, meta('s-user', { name: 'Fix login bug' }), meta('s-user2', { name: 'Docs pass', isArchived: true }), qa]

  it('standard mode lists every project session with normal chrome and the switch-back menu; orchestration restores the command bar on the same session', async () => {
    const orch = project({ mode: 'orchestration' })
    const std = project({ mode: 'standard' })

    // orchestration: the list holds only the orchestrator, the title is derived and fixed
    expect(projectSpace.isOrchestrationProject(orch)).toBe(true)
    expect(projectSpace.selectProjectListSessions(sessions, orch, false).map(s => s.id)).toEqual(['orch'])
    expect(projectSpace.orchestratorTitleFor([orch], ORCH)).toBe('Acme Website · Orchestrator')
    const inOrch = await renderPanel(orch, sessions)
    expect(inOrch).toContain('>Orchestrator</span>')
    expect(inOrch).toContain('data-variant="orchestrator"')

    // standard: the full (visible, non-archived) list, orchestrator is a normal renamable session
    expect(projectSpace.isOrchestrationProject(std)).toBe(false)
    const listed = projectSpace.selectProjectListSessions(sessions, std, false).map(s => s.id).sort()
    expect(listed).toEqual(['orch', 's-qa', 's-user'])      // every active project session; the archived one stays out, as before
    expect(projectSpace.selectProjectListSessions(sessions, std, true).map(s => s.id)).toEqual(['s-user2'])
    expect(projectSpace.orchestratorTitleFor([std], ORCH)).toBeUndefined()
    const i18n = createInstance()
    await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
    const modeMenu = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}><TooltipProvider><ProjectListModeMenu project={std} /></TooltipProvider></I18nextProvider>,
    )
    expect(modeMenu).toContain('Switch to orchestrator mode')

    // back: same orchestrator session, command bar again, nothing created
    chatPageCalls.length = 0
    const back = await renderPanel(project({ mode: 'orchestration' }), sessions)
    expect(back).toContain('data-session="orch"')
    expect(back).toContain('>Orchestrator</span>')
    expect(chatPageCalls.every(c => c.sessionId === 'orch' && c.variant === 'orchestrator')).toBe(true)
    expect(sessions.map(s => s.id)).toEqual(['orch', 's-user', 's-user2', 's-qa'])   // no session added/removed
  })
})
