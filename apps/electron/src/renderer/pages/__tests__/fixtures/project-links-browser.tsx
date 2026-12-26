import { act } from 'react'
import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { ProjectLinksSection, type LinksApi, type ProjectLinksState } from '../../ProjectLinksSection'

await i18n.use(initReactI18next).init({
  lng: 'en',
  resources: { en: { translation: en } },
  keySeparator: false,
  interpolation: { escapeValue: false },
})
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
const peers = [
  { projectId: 'peer-a', name: 'Example', linked: false, canManage: true },
  { projectId: 'peer-b', name: 'Example', linked: true, canManage: true },
]
const calls: unknown[][] = []
let projects = peers
let reads = 0
let refuse = false
let resolvePending: ((state: ProjectLinksState) => void) | undefined
const api: LinksApi = {
  async getProjectLinks(workspaceId, projectId) {
    reads++
    return { projectId, canManage: true, projects: workspaceId === 'other-workspace' ? [] : projects }
  },
  async setProjectLink(workspaceId, projectId, peerId, linked) {
    calls.push([workspaceId, projectId, peerId, linked])
    if (refuse) {
      projects = projects.map(peer => peer.projectId === peerId ? { ...peer, canManage: false } : peer)
      throw { code: 'PROJECT_LINK_BUSY' }
    }
    const state = {
      projectId,
      canManage: true,
      projects: projects.map(peer => peer.projectId === peerId ? { ...peer, linked } : peer),
    }
    if (projectId === 'pending-project') {
      return new Promise(resolve => { resolvePending = resolve })
    }
    projects = state.projects
    return state
  },
}

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

function button(label: string, scope: ParentNode = document) {
  const found = Array.from(scope.querySelectorAll('button')).find(
    candidate => (candidate.getAttribute('aria-label') ?? candidate.textContent?.trim()) === label,
  )
  check(found, `Missing button: ${label}`)
  return found
}

async function click(element: HTMLButtonElement) {
  await act(async () => { element.click() })
}

async function render(workspaceId: string, projectId: string, bridge = api) {
  await act(async () => {
    root.render(<ProjectLinksSection workspaceId={workspaceId} projectId={projectId} api={bridge} />)
  })
}

async function openConfirmation() {
  await click(button('Link Example (peer-a)'))
  const dialog = document.querySelector('[role="dialog"]')
  check(dialog, 'Expected a mounted link confirmation')
  return dialog
}

try {
  await render('workspace', 'project')
  check(document.querySelector('li')?.textContent?.includes('Not linked'), 'Missing explicit unlinked status')
  button('Unlink Example (peer-b)')
  const dialog = await openConfirmation()
  check(dialog.textContent?.includes('Example (peer-a)'), 'Confirmation did not identify the target')
  check(dialog.textContent?.includes('memory, files, or context'), 'Missing confirmation privacy reminder')
  check(document.activeElement === button('Cancel', dialog), 'Confirmation should focus Cancel first')
  check(calls.length === 0, 'Opening confirmation mutated the link')
  await act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  check(!document.querySelector('[role="dialog"]'), 'Escape left confirmation open')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  check(document.activeElement === button('Link Example (peer-a)'), 'Closing confirmation did not restore focus')
  check(calls.length === 0, 'Dismissing confirmation mutated the link')

  await click(button('Link', await openConfirmation()))
  check(JSON.stringify(calls[0]) === '["workspace","project","peer-a",true]', 'Incorrect link request')
  check(reads === 1, 'A successful mutation should render its authoritative response')
  check(!document.querySelector('li')?.textContent?.includes('Not linked'), 'Link state did not update')
  await click(button('Unlink Example (peer-a)'))
  check(JSON.stringify(calls[1]) === '["workspace","project","peer-a",false]', 'Incorrect unlink request')

  refuse = true
  await click(button('Link', await openConfirmation()))
  check(document.querySelector('[role="alert"]')?.textContent?.includes('busy'), 'Missing coded race refusal')
  check(button('Link Example (peer-a)').disabled, 'Refused project was not locked after refresh')
  refuse = false
  projects = peers
  await click(button('Refresh'))
  check(!button('Link Example (peer-a)').disabled, 'Refresh did not restore available actions')

  await openConfirmation()
  await render('workspace', 'pending-project')
  check(!document.querySelector('[role="dialog"]'), 'Project switch retained another project confirmation')
  await click(button('Link', await openConfirmation()))
  check(resolvePending, 'Expected an in-flight mutation')
  const complete = resolvePending
  await render('other-workspace', 'pending-project')
  await act(async () => {
    complete({ projectId: 'pending-project', canManage: true, projects: peers })
  })
  check(!document.querySelector('li'), 'Previous workspace response replaced current state')
  check(document.body.textContent?.includes('No other projects'), 'Missing empty state in the new workspace')

  await render('workspace', 'project', { getProjectLinks: api.getProjectLinks })
  check(document.querySelector('[role="alert"]')?.textContent?.includes('unavailable'), 'Missing older bridge unavailable state')
  check(!document.querySelector('li'), 'Older bridge exposed a link action')
  result.textContent = 'PROJECT_LINKS_BROWSER_PASSED'
} catch (error) {
  result.textContent = String(error)
}
