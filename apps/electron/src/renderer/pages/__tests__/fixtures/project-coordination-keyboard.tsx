import { createRoot } from 'react-dom/client'
import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { ProjectCoordinationSection } from '../../ProjectCoordinationSection'

await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false, interpolation: { escapeValue: false } })
const base = { budget: { maxAttempts: 1 }, attempts: 0, startedAt: 1, deadline: 600001, status: 'needs_review', results: [], activity: [] }
let runs: any[] = [
  { ...base, id: 'reply', hubProjectId: 'hub', briefs: [{ projectId: 'self', text: 'Reply brief', approval: 'stamp' }], manualReplyApproval: 'stamp' },
  { ...base, id: 'complete', hubProjectId: 'self', briefs: [{ projectId: 'hub', text: 'Completion brief', approval: 'stamp' }], canComplete: true },
]
const api: any = {
  async getProjectLinks(_w: string, projectId: string) { return { projectId, projects: [{ projectId: 'hub', name: 'Hub', linked: true }] } },
  async getProjectCoordination(_w: string, projectId: string) { return { projectId, policies: [], runApprovals: [], runs, tasks: [], contracts: [] } },
  async submitProjectCoordinationReply(_w: string, _p: string, id: string, input: any) {
    ;(window as any).reply = input.text
    runs = runs.map(run => run.id === id ? { ...run, manualReplyApproval: undefined, results: [{ projectId: 'self', kind: 'manual', text: input.text }] } : run)
  },
  async completeProjectCoordination(_w: string, _p: string, id: string) {
    ;(window as any).completed = id
    runs = runs.map(run => run.id === id ? { ...run, status: 'completed', canComplete: false } : run)
  },
}
createRoot(document.getElementById('root')!).render(<ProjectCoordinationSection workspaceId="workspace" projectId="self" api={api} />)
