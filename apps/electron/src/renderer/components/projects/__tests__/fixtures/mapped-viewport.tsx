import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { SessionMeta } from '@/atoms/sessions'
import { MappedTreeView } from '../../MappedView'
import { buildMappedTree, filterInactiveTeams } from '../../mapped-tree'
import '@/index.css'

const now = Date.now()
const project = { workspaceId: 'workspace', projectId: 'project' }
const orchestrator: SessionMeta = { ...project, id: 'root', name: 'Orchestrator' }
const leads: SessionMeta[] = Array.from({ length: 5 }, (_, i) => ({
  ...project,
  id: `lead-${i}`,
  parentSessionId: 'root',
  isProcessing: i !== 3,
  team: { teamSlug: 'engineering', profileId: 'lead' },
  delegation: {
    kind: 'team', status: 'running', title: `Assignment ${i}`,
    task: 'Work on the project', startedAt: now - i, updatedAt: now,
  },
}))
const members: SessionMeta[] = Array.from({ length: 5 }, (_, i) => ({
  ...project,
  id: `member-${i}`,
  parentSessionId: `lead-${i % 3}`,
  isProcessing: true,
  team: { teamSlug: 'engineering', profileId: `member-${i}` },
  delegation: {
    kind: 'member', status: 'running', title: `Member task ${i}`,
    task: 'Work on the assignment', startedAt: now - i, updatedAt: now,
  },
}))
const otherSessions: SessionMeta[] = Array.from({ length: 750 }, (_, i) => ({ ...project, id: `other-${i}` }))
const renderer = createRoot(document.getElementById('app')!)

function render(assignmentCount: number) {
  const sessions = assignmentCount ? [orchestrator, ...leads.slice(0, assignmentCount), ...members, ...otherSessions] : [orchestrator]
  const tree = buildMappedTree({ orchestrator, sessions, teams: [] })
  const { visible, hidden } = filterInactiveTeams(tree, now)
  flushSync(() => renderer.render(
    <MappedTreeView tree={tree} visibleTeams={visible} hiddenTeams={hidden} showInactive={false}
      onShowInactiveChange={() => {}} orientation="vertical" canToggleOrientation={false}
      onOrientationChange={() => {}} now={now} onOpenSession={() => {}} />,
  ))
}

function card(key: string): HTMLElement {
  const node = document.querySelector<HTMLElement>(`[role="treeitem"][data-key="${key}"]`)
  if (!node) throw new Error(`Missing card ${key}`)
  return node
}

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 100))

function check(condition: boolean, description: string) {
  if (!condition) throw new Error(description)
}

async function verify() {
  render(0)
  await settle()
  const root = card('orchestrator')
  const pane = root.closest<HTMLElement>('.overflow-auto')!
  const fullyVisible = (node: HTMLElement) => {
    const bounds = pane.getBoundingClientRect()
    const rect = node.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && rect.left >= bounds.left - 1 && rect.top >= bounds.top - 1
      && rect.right <= bounds.left + pane.clientWidth + 1 && rect.bottom <= bounds.top + pane.clientHeight + 1
  }

  render(4)
  await settle()
  check(document.querySelectorAll('[role="treeitem"]').length === 10, 'The four assignments and five members must mount')
  check(fullyVisible(root), 'Late assignments displaced the orchestrator')
  const first = card('team:engineering#lead-0')
  first.focus()
  pane.scrollLeft = 0
  pane.scrollTop = 0
  render(5)
  await settle()
  check(pane.scrollLeft === 0 && pane.scrollTop === 0, 'Late assignment reset manual navigation')
  check(document.activeElement === first, 'Late assignment moved focus')

  document.querySelector<HTMLButtonElement>('[aria-label="mappedView.zoomFit"]')!.click()
  await settle()
  const cards = Array.from(document.querySelectorAll<HTMLElement>('[role="treeitem"]'))
  check(cards.length === 11 && cards.every(fullyVisible), 'Fit did not show every Map card')
}

const result = document.getElementById('result')!
verify().then(
  () => { result.textContent = 'MAPPED_VIEWPORT_PASSED' },
  (error: unknown) => { result.textContent = String(error) },
)
