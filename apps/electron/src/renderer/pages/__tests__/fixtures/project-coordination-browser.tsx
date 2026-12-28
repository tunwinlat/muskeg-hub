import { act } from 'react'
import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { ProjectCoordinationSection } from '../../ProjectCoordinationSection'

await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false, interpolation: { escapeValue: false } })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const root = createRoot(document.getElementById('root')!)
const result = document.getElementById('result')!
const peers = [{ projectId: 'a', name: 'Alpha', linked: true }, { projectId: 'b', name: 'Beta', linked: true }]
const calls: unknown[][] = []
const reads: string[] = []
let finishReply: (() => void) | undefined
let runs: any[] = []
const api: any = {
  async getProjectLinks(_w: string, projectId: string) { return { projectId, projects: peers } },
  async getProjectCoordination(workspace: string, projectId: string) {
    reads.push(workspace)
    return { projectId, policies: [], runApprovals: [{ projectId: 'a', approval: 'stamp-a' }, { projectId: 'b', approval: 'stamp-b' }], runs, tasks: [], contracts: [] }
  },
  async startProjectCoordination(workspace: string, input: any) {
    calls.push(['start', workspace, input])
    runs = [{ id: 'run-1', hubProjectId: input.hubProjectId, briefs: input.briefs, budget: input.budget, attempts: 0, startedAt: 1, deadline: 600001, status: 'running', results: [], activity: [] }]
  },
  async submitProjectCoordinationReply(...args: unknown[]) {
    calls.push(['reply', ...args])
    await new Promise<void>(resolve => { finishReply = resolve })
  },
  async completeProjectCoordination(...args: unknown[]) { calls.push(['complete', ...args]) },
  async stopProjectCoordination(...args: unknown[]) { calls.push(['stop', ...args]); runs = [] },
}
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
function button(key: string) {
  const found = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === i18n.t(key))
  check(found, `Missing button ${key}`)
  return found
}
async function click(element: HTMLElement) { await act(async () => { element.click() }) }
async function render(workspace: string, project: string) {
  await act(async () => { root.render(<ProjectCoordinationSection workspaceId={workspace} projectId={project} api={api} />) })
}
function inputText(element: HTMLTextAreaElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(element, text)
  element.dispatchEvent(new Event('input', { bubbles: true }))
}
try {
  await render('workspace', 'hub')
  const details = Array.from(document.querySelectorAll('details')).find(d => d.querySelector('summary')?.textContent === i18n.t('projectCoordination.start'))!
  check(details, 'Missing coordination controls')
  details.open = true
  for (const name of ['Alpha', 'Beta']) {
    const label = Array.from(details.querySelectorAll('label')).find(l => l.textContent?.trim() === name)
    check(label, `Missing ${name}`)
    await click(label.querySelector('input')!)
    const textarea = details.querySelector(`textarea[aria-label="${i18n.t('projectCoordination.peerBrief', { name })}"]`) as HTMLTextAreaElement
    check(textarea, `Missing brief for ${name}`)
    await act(async () => { inputText(textarea, `${name} approved text`) })
  }
  await click(button('projectCoordination.reviewRun'))
  check(calls.slice().length === 0, 'Review caused mutation')
  check(details.textContent?.includes('Alpha approved text') && details.textContent?.includes('Beta approved text'), 'Review omitted text')
  await click(button('projectCoordination.approveStart'))
  check(calls.slice().length === 1, 'Expected exactly one start')
  const [kind, workspace, input] = calls[0] as [string, string, any]
  check(kind === 'start' && workspace === 'workspace' && input.hubProjectId === 'hub' && typeof input.requestId === 'string', 'Wrong start identity')
  check(JSON.stringify(input.briefs) === JSON.stringify([{ projectId: 'a', text: 'Alpha approved text', approval: 'stamp-a' }, { projectId: 'b', text: 'Beta approved text', approval: 'stamp-b' }]), 'Wrong reviewed briefs or stamps')
  check(JSON.stringify(input.budget) === JSON.stringify({ maxAttempts: 12, durationMinutes: 10 }), 'Wrong budget')
  await click(button('projectCoordination.stop'))
  check(JSON.stringify(calls[1]) === JSON.stringify(['stop', 'workspace', 'hub', 'run-1']) && calls.slice().length === 2, 'Wrong stop request')
  await click(details.querySelector('label input')!)
  await render('other-workspace', 'other-project')
  check(!document.querySelector('textarea[aria-label="' + i18n.t('projectCoordination.peerBrief', { name: 'Alpha' }) + '"]'), 'Stale draft survived keyed switch')
  check(calls.slice().length === 2, 'Switch caused mutation')
  runs = [{ id: 'manual', hubProjectId: 'hub', briefs: [{ projectId: 'other-project', text: 'Brief', approval: 'a' }], budget: { maxAttempts: 1 }, attempts: 0, startedAt: 1, deadline: 600001, status: 'needs_review', results: [], activity: [], manualReplyApproval: 'manual-stamp', canComplete: false }]
  await render('manual-workspace', 'other-project')
  const exchange = Array.from(document.querySelectorAll('details')).find(d => d.textContent?.includes('Brief'))!
  check(exchange, 'Missing manual exchange')
  exchange.open = true
  const reply = exchange.querySelector('textarea')!
  await act(async () => { inputText(reply, 'Exact reply\nSecond line') })
  await click(button('projectCoordination.reviewReply'))
  check(exchange.querySelector('pre')?.textContent === 'Exact reply\nSecond line', 'Reply preview changed text')
  check(calls.slice().length === 2, 'Review submitted reply')
  await render('isolated-workspace', 'other-project')
  check(!document.querySelector('pre')?.textContent?.includes('Exact reply'), 'Review survived workspace switch')
  await render('manual-workspace', 'other-project')
  const replyAgain = document.querySelector('textarea')!
  await act(async () => { inputText(replyAgain, 'Exact reply\nSecond line') })
  await click(button('projectCoordination.reviewReply'))
  await click(button('projectCoordination.submitReply'))
  check(calls.slice().length === 3 && (calls[2] as any[])[4].text === 'Exact reply\nSecond line', 'Wrong reply submission')
  check(finishReply, 'Reply submission was expected to remain pending')
  const manualRun = runs[0]
  runs = []
  await render('pending-switch-workspace', 'other-project')
  const readsAfterSwitch = reads.slice()
  await act(async () => { finishReply?.() })
  check(JSON.stringify(reads) === JSON.stringify(readsAfterSwitch), 'Late reply refreshed the old workspace')
  check(!document.body.textContent?.includes('Exact reply'), 'Late reply exposed the old draft')
  runs = [{ ...manualRun, hubProjectId: 'other-project', manualReplyApproval: undefined, canComplete: true }]
  await render('completion-workspace', 'other-project')
  await click(button('projectCoordination.completeRun'))
  check(calls.slice().length === 3, 'Completion review mutated')
  await click(button('projectCoordination.confirmCompletion'))
  check(calls.slice().length === 4 && (calls[3] as any[])[0] === 'complete', 'Completion missing')
  result.textContent = 'PROJECT_COORDINATION_BROWSER_PASSED'
} catch (error) { result.textContent = String(error) }
