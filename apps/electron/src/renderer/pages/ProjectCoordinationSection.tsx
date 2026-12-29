import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Info_Section } from '@/components/info/Info_Section'
import { CoordinationActivity } from '@/components/projects/CoordinationActivity'
import type { ElectronAPI } from '../../shared/types'
import type {
  CoordinationContract, CoordinationSnapshot, CoordinationTask, DirectionalPolicy, ReviewedPeer, StartCoordination,
} from '@craft-agent/shared/projects/coordination-contract'
import type { ProjectLinkState } from '@craft-agent/shared/projects/types'

type Api = Pick<ElectronAPI,
  'getProjectLinks' | 'getProjectCoordination' | 'setProjectCoordinationPolicy' | 'startProjectCoordination' |
  'stopProjectCoordination' | 'submitProjectCoordinationReply' | 'completeProjectCoordination' | 'setProjectCoordinationTask' | 'draftProjectCoordinationContract' | 'approveProjectCoordinationContract'
>

function newCoordinationId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
}

function isRunCapacityError(error: unknown): boolean {
  if (typeof error === 'string') return /\bCOORDINATION_RUN_CAPACITY\b/.test(error)
  if (!error || typeof error !== 'object') return false
  if ('code' in error && error.code === 'COORDINATION_RUN_CAPACITY') return true
  return 'message' in error && typeof error.message === 'string' && /\bCOORDINATION_RUN_CAPACITY\b/.test(error.message)
}

const statusLabels = {
  running: 'projectCoordination.running', needs_review: 'projectCoordination.reviewStatus', completed: 'projectCoordination.replied', stopped: 'projectCoordination.stopped', expired: 'projectCoordination.expired',
}

const reviewReasons: Record<string, string> = {
  provider_unavailable: 'projectCoordination.providerUnavailable',
  authorization_changed: 'projectCoordination.revoked',
  delivery_unconfirmed: 'projectCoordination.unconfirmed',
  budget_exhausted: 'projectCoordination.budgetExhausted',
}

export function ProjectCoordinationSection({ workspaceId, projectId, api }: {
  workspaceId: string
  projectId: string
  api: Api
}) {
  return <CoordinationContent key={JSON.stringify([workspaceId, projectId])} workspaceId={workspaceId} projectId={projectId} api={api} />
}

function CoordinationContent({ workspaceId, projectId, api }: { workspaceId: string; projectId: string; api: Api }) {
  const { t, i18n } = useTranslation()
  const formatDate = (time: number) => new Date(time).toLocaleString(i18n.resolvedLanguage)
  const [snapshot, setSnapshot] = React.useState<CoordinationSnapshot | null>(null)
  const [links, setLinks] = React.useState<ProjectLinkState['projects']>([])
  const [failure, setFailure] = React.useState<string | null>(null)
  const [pending, setPending] = React.useState<string | null>(null)
  const [briefs, setBriefs] = React.useState<Record<string, string>>({})
  const [duration, setDuration] = React.useState('10')
  const [attempts, setAttempts] = React.useState('12')
  const [review, setReview] = React.useState<StartCoordination | null>(null)
  const [contractText, setContractText] = React.useState('')
  const [contractId, setContractId] = React.useState('')
  const [contractVersion, setContractVersion] = React.useState('')
  const [approval, setApproval] = React.useState<{ contract: CoordinationContract; eligible: ReviewedPeer[]; recipients: string[] } | null>(null)
  const [task, setTask] = React.useState<{ runId: string; title: string; ownerProjectId: string; dependencies: string[] } | null>(null)
  const [replyDrafts, setReplyDrafts] = React.useState<Record<string, string>>({})
  const [replyReview, setReplyReview] = React.useState<{ runId: string; text: string; approval: string; requestId: string } | null>(null)
  const [completion, setCompletion] = React.useState<string | null>(null)
  const generation = React.useRef(0)
  const busy = React.useRef(false)
  const approvals = React.useRef(new Map<string, string>())
  const exchangeSummaries = React.useRef(new Map<string, HTMLElement>())
  const focusExchange = (id: string) => exchangeSummaries.current.get(id)?.focus()
  const focusOnMount = React.useCallback((element: HTMLButtonElement | null) => element?.focus(), [])

  const load = React.useCallback(async () => {
    const request = ++generation.current
    const [coords, graph] = await Promise.all([
      api.getProjectCoordination(workspaceId, projectId), api.getProjectLinks(workspaceId, projectId),
    ])
    if (request !== generation.current) return
    if (coords.projectId !== projectId || graph.projectId !== projectId) throw new Error('Wrong project')
    const nextApprovals = new Map(coords.runs.flatMap(run => run.manualReplyApproval ? [[run.id, run.manualReplyApproval] as const] : []))
    const previousApprovals = approvals.current
    setReplyDrafts(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => nextApprovals.has(id) && nextApprovals.get(id) === previousApprovals.get(id))))
    setReplyReview(previous => previous && nextApprovals.get(previous.runId) === previous.approval ? previous : null)
    setCompletion(previous => previous && coords.runs.some(run => run.id === previous && run.hubProjectId === projectId && run.canComplete) ? previous : null)
    approvals.current = nextApprovals
    setSnapshot(coords)
    setLinks(graph.projects.filter(peer => peer.linked))
  }, [api, projectId, workspaceId])

  React.useEffect(() => {
    let mounted = true
    const refresh = () => {
      if (busy.current || document.visibilityState === 'hidden') return
      void load().catch(() => {
        if (!mounted) return
        setSnapshot(null)
        setLinks([])
        setFailure(t('projectCoordination.unavailable'))
      })
    }
    refresh()
    const timer = window.setInterval(refresh, 5000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      mounted = false
      generation.current++
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [load])

  async function mutate(label: string, perform: () => Promise<unknown>, done?: () => void) {
    if (busy.current) return
    busy.current = true
    const request = ++generation.current
    setPending(label)
    setFailure(null)
    try {
      await perform()
      if (request !== generation.current) return
      done?.()
      await load()
    } catch (error) {
      if (request === generation.current || request + 1 === generation.current) {
        setFailure(t(isRunCapacityError(error) ? 'projectCoordination.runCapacity' : 'projectCoordination.mutationFailed'))
      }
    } finally {
      busy.current = false
      setPending(null)
    }
  }

  const label = (id: string) => id === projectId ? t('projectCoordination.thisProject') : links.find(peer => peer.projectId === id)?.name ?? id
  const getPolicy = (from: string, to: string): DirectionalPolicy =>
    snapshot?.policies.find(policy => policy.fromProjectId === from && policy.toProjectId === to)
    ?? { fromProjectId: from, toProjectId: to, automation: false, contract: false }
  const runApprovals = new Map(snapshot?.runApprovals.map(peer => [peer.projectId, peer.approval]))
  const automaticPeers = links.filter(peer => runApprovals.has(peer.projectId))
  const selected = automaticPeers.filter(peer => Object.hasOwn(briefs, peer.projectId))
  const runs = snapshot?.runs ?? []
  const taskRun = task && runs.find(run => run.id === task.runId)
  const contractPeers = links.filter(peer => getPolicy(projectId, peer.projectId).contract)

  function updateTask(item: CoordinationTask, status: CoordinationTask['status']) {
    void mutate(item.id, () => api.setProjectCoordinationTask(workspaceId, projectId, { ...item, status }))
  }

  return <Info_Section title={t('projectCoordination.title')}>
    <div className="space-y-5 p-4">
      {failure && <p role="alert" className="text-label text-destructive">{failure}</p>}
      {!snapshot && !failure && <p role="status" className="text-label">{t('common.loading')}</p>}
      {snapshot && <>
        {links.length === 0 && <p className="text-label text-tertiary">{t('projectCoordination.noLinks')}</p>}
        {links.length > 0 && <details>
          <summary className="cursor-pointer text-label font-medium">{t('projectCoordination.linkPrivacy')}</summary>
          {links.map(peer => <fieldset key={peer.projectId} className="mt-3 rounded-lg border border-separator p-3">
            <legend className="px-1 text-label">{peer.name}</legend>
            {[getPolicy(projectId, peer.projectId), getPolicy(peer.projectId, projectId)].map(policy =>
              <div key={policy.fromProjectId} className="mt-2 space-y-1">
                <p className="text-label-sm">{label(policy.fromProjectId)} → {label(policy.toProjectId)}</p>
                {(['automation', 'contract'] as const).map(setting => <label className="flex gap-2 text-label-sm" key={setting}>
                  <input type="checkbox" checked={policy[setting]} disabled={pending !== null}
                    onChange={event => {
                      const enabled = event.currentTarget.checked
                      void mutate('policy', () => api.setProjectCoordinationPolicy(workspaceId, { ...policy, [setting]: enabled }))
                    }} />
                  {setting === 'automation' ? t('projectCoordination.allowAutomation') : t('projectCoordination.allowContract')}
                </label>)}
              </div>)}
          </fieldset>)}
        </details>}
        {automaticPeers.length > 0 && <details>
          <summary className="cursor-pointer text-label font-medium">{t('projectCoordination.start')}</summary>
          <p className="mt-2 text-label-sm text-tertiary">{t('projectCoordination.choosePeers')}</p>
          {automaticPeers.map(peer => <div key={peer.projectId} className="mt-3">
            <label className="flex gap-2 text-label">
              <input type="checkbox" checked={Object.hasOwn(briefs, peer.projectId)} disabled={!!review || pending !== null}
                onChange={event => {
                  const checked = event.currentTarget.checked
                  setBriefs(previous => {
                    const next = { ...previous }
                    if (checked) next[peer.projectId] = ''
                    else delete next[peer.projectId]
                    return next
                  })
                }} />
              {peer.name}
            </label>
            {Object.hasOwn(briefs, peer.projectId) && <Textarea className="mt-2" aria-label={t('projectCoordination.peerBrief', { name: peer.name })}
              maxLength={4000} value={briefs[peer.projectId]} disabled={!!review || pending !== null}
              onChange={event => setBriefs(previous => ({ ...previous, [peer.projectId]: event.target.value }))} />}
          </div>)}
          <div className="my-3 grid gap-3 sm:grid-cols-2">
            <label className="text-label-sm">{t('projectCoordination.minutes')}
              <Input type="number" min={1} max={60} value={duration} disabled={!!review} onChange={event => setDuration(event.target.value)} />
            </label>
            <label className="text-label-sm">{t('projectCoordination.maxAttempts')}
              <Input type="number" min={1} max={32} value={attempts} disabled={!!review} onChange={event => setAttempts(event.target.value)} />
            </label>
          </div>
          {review ? <div className="space-y-2 rounded-lg border border-separator p-3">
            {review.briefs.map(brief => <div key={brief.projectId}>
              <p className="text-label font-medium">{label(brief.projectId)}</p>
              <p className="whitespace-pre-wrap break-words text-label-sm">{brief.text}</p>
            </div>)}
            <p className="text-label-sm">{t('projectCoordination.reviewBudget', { attempts: review.budget?.maxAttempts, minutes: review.budget?.durationMinutes })}</p>
            <Button variant="secondary" disabled={pending !== null} onClick={() => setReview(null)}>{t('common.edit')}</Button>
            <Button className="ml-2" variant="primary" disabled={pending !== null} onClick={() => {
              void mutate('start', () => api.startProjectCoordination(workspaceId, review), () => {
                setReview(null)
                setBriefs({})
              })
            }}>{t('projectCoordination.approveStart')}</Button>
          </div> : <Button variant="secondary"
            disabled={pending !== null || !selected.length || selected.length > 8 ||
              selected.some(peer => !briefs[peer.projectId]?.trim()) ||
              !Number.isInteger(Number(duration)) || Number(duration) < 1 || Number(duration) > 60 ||
              !Number.isInteger(Number(attempts)) || Number(attempts) < selected.length || Number(attempts) > 32}
            onClick={() => setReview({
              requestId: newCoordinationId(), hubProjectId: projectId,
              briefs: selected.map(peer => ({ projectId: peer.projectId, text: briefs[peer.projectId]!, approval: runApprovals.get(peer.projectId)! })),
              budget: { maxAttempts: Number(attempts), durationMinutes: Number(duration) },
            })}>{t('projectCoordination.reviewRun')}</Button>}
        </details>}
        <CoordinationActivity items={runs.map(run => ({
          id: run.id, title: run.hubProjectId === projectId ? t('projectCoordination.startedHere') : t('projectCoordination.from', { name: label(run.hubProjectId) }),
          status: t(statusLabels[run.status]), recipients: run.briefs.map(brief => label(brief.projectId)),
          budget: `${run.attempts} / ${run.budget.maxAttempts}`, deadline: formatDate(run.deadline),
          busyReason: run.status === 'running' ? run.activity.filter(event => event.kind === 'queued').map(event => label(event.projectId ?? '')).join(', ') : undefined,
          manualEscalation: run.activity.map(event => event.detail && reviewReasons[event.detail] && t(reviewReasons[event.detail]!)).filter(Boolean).join(' '),
          canStop: run.hubProjectId === projectId && (run.status === 'running' || run.status === 'needs_review'),
        }))} stoppingId={pending} onStop={id => void mutate(id, () => api.stopProjectCoordination(workspaceId, projectId, id))} />
        {runs.map(run => <details key={run.id} className="rounded-lg border border-separator p-3">
          <summary ref={element => { if (element) exchangeSummaries.current.set(run.id, element); else exchangeSummaries.current.delete(run.id) }} className="cursor-pointer text-label-sm">{t('projectCoordination.exchange', { time: formatDate(run.startedAt) })}</summary>
          {run.briefs.map(brief => <div key={brief.projectId} className="mt-2 break-words text-label-sm">
            <p className="font-medium">{label(brief.projectId)}</p>
            <p className="whitespace-pre-wrap">{brief.text}</p>
            {(run.hubProjectId === projectId || brief.projectId === projectId) && (run.status === 'running' || run.status === 'needs_review' || run.status === 'expired') && Date.now() >= run.deadline && !run.results.some(result => result.projectId === brief.projectId) && <p className="text-tertiary">{t('projectCoordination.replyDeadlinePassed')}</p>}
            {run.results.filter(result => result.projectId === brief.projectId).map(result =>
              <div key={result.projectId} className="mt-2">{result.kind === 'manual' && <p className="text-tertiary">{t('projectCoordination.manualReply')}</p>}<p className="whitespace-pre-wrap">{result.text}</p>{result.submittedAt != null && <p className="text-tertiary">{t('projectCoordination.replySubmittedAt', { time: formatDate(result.submittedAt) })}</p>}</div>)}
          </div>)}
          {run.manualReplyApproval && <div className="mt-3 space-y-2">
            <label className="block text-label-sm">{t('projectCoordination.replyTo', { name: label(run.hubProjectId) })}
              <Textarea maxLength={4000} value={replyDrafts[run.id] ?? ''} disabled={pending !== null || replyReview?.runId === run.id}
                onChange={event => setReplyDrafts(previous => ({ ...previous, [run.id]: event.target.value }))} />
            </label>
            {replyReview?.runId === run.id ? <div className="space-y-2 rounded-lg border border-separator p-3">
              <p className="text-label-sm">{t('projectCoordination.replyTo', { name: label(run.hubProjectId) })}</p>
              <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-label-sm">{replyReview.text}</pre>
              <Button ref={focusOnMount} variant="secondary" disabled={pending !== null} onClick={() => { setReplyReview(null); requestAnimationFrame(() => exchangeSummaries.current.get(run.id)?.parentElement?.querySelector('textarea')?.focus()) }}>{t('common.edit')}</Button>
              <Button className="ml-2" variant="primary" disabled={pending !== null || run.manualReplyApproval !== replyReview.approval}
                onClick={() => void mutate('reply', () => api.submitProjectCoordinationReply(workspaceId, projectId, run.id, {
                  requestId: replyReview.requestId, approval: replyReview.approval, text: replyReview.text,
                }), () => { setReplyReview(null); setReplyDrafts(previous => ({ ...previous, [run.id]: '' })); focusExchange(run.id) })}>{t('projectCoordination.submitReply')}</Button>
            </div> : <Button variant="secondary" disabled={pending !== null || !replyDrafts[run.id]?.trim() || new TextEncoder().encode(replyDrafts[run.id] ?? '').length > 4000 || replyReview !== null}
              onClick={() => setReplyReview({ runId: run.id, text: replyDrafts[run.id]!, approval: run.manualReplyApproval!, requestId: newCoordinationId() })}>{t('projectCoordination.reviewReply')}</Button>}
          </div>}
          {run.hubProjectId === projectId && run.canComplete && <div className="mt-3 space-y-2">
            {completion === run.id ? <><p className="text-label-sm">{t('projectCoordination.completeRunDescription')}</p>
              <Button ref={focusOnMount} variant="secondary" disabled={pending !== null} onClick={() => { setCompletion(null); focusExchange(run.id) }}>{t('common.cancel')}</Button>
              <Button className="ml-2" variant="primary" disabled={pending !== null} onClick={() => void mutate('complete', () => api.completeProjectCoordination(workspaceId, projectId, run.id), () => { setCompletion(null); focusExchange(run.id) })}>{t('projectCoordination.confirmCompletion')}</Button>
            </> : <Button variant="secondary" disabled={pending !== null} onClick={() => setCompletion(run.id)}>{t('projectCoordination.completeRun')}</Button>}
          </div>}
          <h3 className="mt-3 text-label-sm font-medium">{t('projectCoordination.tasks')}</h3>
          {snapshot.tasks.filter(item => item.runId === run.id).map(item => <div key={item.id} className="mt-2 text-label-sm">
            <p>{item.title} · {label(item.ownerProjectId)} · {item.status === 'done' ? t('projectCoordination.done') : t('common.open')}</p>
            {item.dependsOnTaskIds.length > 0 && <p className="text-tertiary">{t('projectCoordination.depends', { tasks: item.dependsOnTaskIds.map(id => snapshot.tasks.find(other => other.id === id)?.title ?? '').filter(Boolean).join(', ') })}</p>}
            {(run.hubProjectId === projectId || item.ownerProjectId === projectId) &&
              <Button variant="secondary" disabled={pending !== null} onClick={() => updateTask(item, item.status === 'open' ? 'done' : 'open')}>
                {item.status === 'open' ? t('projectCoordination.markDone') : t('projectCoordination.reopen')}
              </Button>}
          </div>)}
          {run.hubProjectId === projectId && task?.runId !== run.id && <Button className="mt-2" variant="secondary"
            onClick={() => setTask({ runId: run.id, title: '', ownerProjectId: projectId, dependencies: [] })}>{t('projectCoordination.addTask')}</Button>}
          {task && taskRun?.id === run.id && <div className="mt-3 space-y-2">
            <Input aria-label={t('projectCoordination.taskTitle')} placeholder={t('projectCoordination.taskTitle')} value={task.title} maxLength={400} onChange={event => setTask({ ...task, title: event.target.value })} />
            <label className="block text-label-sm">{t('projectCoordination.owner')} <select className="ml-2 rounded border border-separator bg-background p-1"
              value={task.ownerProjectId} onChange={event => setTask({ ...task, ownerProjectId: event.target.value })}>
              {[projectId, ...run.briefs.map(brief => brief.projectId)].map(id => <option key={id} value={id}>{label(id)}</option>)}
            </select></label>
            {snapshot.tasks.filter(item => item.runId === run.id).map(item => <label key={item.id} className="flex gap-2 text-label-sm">
              <input type="checkbox" checked={task.dependencies.includes(item.id)} onChange={event => setTask({
                ...task, dependencies: event.target.checked ? [...task.dependencies, item.id] : task.dependencies.filter(id => id !== item.id),
              })} /> {t('projectCoordination.depends', { tasks: item.title })}
            </label>)}
            <Button variant="primary" disabled={pending !== null || !task.title.trim()} onClick={() => {
              void mutate('task', () => api.setProjectCoordinationTask(workspaceId, projectId, {
                id: newCoordinationId(), runId: task.runId, ownerProjectId: task.ownerProjectId, title: task.title, dependsOnTaskIds: task.dependencies, status: 'open',
              }), () => setTask(null))
            }}>{t('projectCoordination.saveTask')}</Button>
          </div>}
        </details>)}
        <details>
          <summary className="cursor-pointer text-label font-medium">{t('projectCoordination.contracts')}</summary>
          {snapshot.contracts.map(contract => <div key={JSON.stringify([contract.fromProjectId, contract.id, contract.version])} className="mt-3 space-y-2 rounded-lg border border-separator p-3">
            <p className="break-words text-label">{contract.id} · {contract.version} · {label(contract.fromProjectId)}</p>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-label-sm">{contract.text}</pre>
            {contract.approvedRecipientIds.length > 0 && <p className="text-label-sm">{t('projectCoordination.sharedWith', { names: contract.approvedRecipientIds.map(label).join(', ') })}</p>}
            {contract.fromProjectId === projectId && contractPeers.length > 0 && <Button variant="secondary"
              disabled={pending !== null} onClick={() => setApproval({
                contract, recipients: [], eligible: contractPeers.flatMap(peer => {
                  const revision = getPolicy(projectId, peer.projectId).revision
                  return revision ? [{ projectId: peer.projectId, approval: revision }] : []
                }),
              })}>{t('projectCoordination.reviewSharing')}</Button>}
          </div>)}
          {approval && <div className="mt-3 space-y-2 rounded-lg border border-separator p-3">
            <p className="text-label-sm">{approval.contract.id} · {approval.contract.version}</p>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words text-label-sm">{approval.contract.text}</pre>
            {approval.eligible.map(peer => <label className="flex gap-2 text-label-sm" key={peer.projectId}>
              <input type="checkbox" checked={approval.recipients.includes(peer.projectId)} disabled={pending !== null}
                onChange={event => setApproval({ ...approval, recipients: event.target.checked ?
                  [...approval.recipients, peer.projectId] : approval.recipients.filter(id => id !== peer.projectId) })} />
              {label(peer.projectId)}
            </label>)}
            <Button variant="secondary" disabled={pending !== null} onClick={() => setApproval(null)}>{t('common.cancel')}</Button>
            <Button className="ml-2" variant="primary" disabled={pending !== null || !approval.recipients.length || approval.recipients.length > 8}
              onClick={() => void mutate('contract', () => api.approveProjectCoordinationContract(workspaceId, projectId,
                approval.contract.id, approval.contract.version, approval.contract.text,
                approval.eligible.filter(peer => approval.recipients.includes(peer.projectId))), () => setApproval(null))}>{t('projectCoordination.approveVersion')}</Button>
          </div>}
          <div className="mt-3 space-y-2">
            <Input aria-label={t('projectCoordination.contractName')} placeholder={t('projectCoordination.contractName')} maxLength={150} value={contractId} onChange={event => setContractId(event.target.value)} />
            <Input aria-label={t('projectCoordination.version')} placeholder={t('projectCoordination.version')} maxLength={150} value={contractVersion} onChange={event => setContractVersion(event.target.value)} />
            <Textarea aria-label={t('projectCoordination.contractText')} placeholder={t('projectCoordination.contractText')} maxLength={16000} value={contractText} onChange={event => setContractText(event.target.value)} />
            <Button variant="secondary" disabled={pending !== null || !contractId.trim() || !contractVersion.trim() || !contractText.trim()}
              onClick={() => void mutate('draft', () => api.draftProjectCoordinationContract(workspaceId, {
                id: contractId.trim(), version: contractVersion.trim(), fromProjectId: projectId, text: contractText,
              }), () => { setContractId(''); setContractVersion(''); setContractText('') })}>{t('projectCoordination.saveVersion')}</Button>
          </div>
        </details>
      </>}
    </div>
  </Info_Section>
}
