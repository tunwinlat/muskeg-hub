/** User-authorized coordination RPC contract. All calls are workspace-scoped. */
export const COORDINATION_CHANNELS = {
  get: 'projects:coordination:get',
  setPolicy: 'projects:coordination:setPolicy',
  start: 'projects:coordination:start',
  stop: 'projects:coordination:stop',
  submitReply: 'projects:coordination:submitReply',
  complete: 'projects:coordination:complete',
  setTask: 'projects:coordination:setTask',
  draftContract: 'projects:coordination:draftContract',
  approveContract: 'projects:coordination:approveContract',
} as const
export interface DirectionalPolicy {
  fromProjectId: string
  toProjectId: string
  automation: boolean
  contract: boolean
  revision?: string
}
export interface PeerBrief { projectId: string; text: string }
export interface ReviewedPeer { projectId: string; approval: string }
export interface CoordinationBudget { maxAttempts: number; durationMinutes: number }
export interface StartCoordination {
  requestId: string
  hubProjectId: string
  briefs: Array<PeerBrief & ReviewedPeer>
  budget?: Partial<CoordinationBudget>
}
export type CoordinationStatus = 'running' | 'needs_review' | 'completed' | 'stopped' | 'expired'
export interface CoordinationResult { projectId: string; text: string; kind?: 'manual'; submittedAt?: number }
export interface CoordinationActivity { at: number; kind: string; projectId?: string; detail?: string }
export interface CoordinationRun { id: string; hubProjectId: string; briefs: PeerBrief[]; budget: CoordinationBudget; startedAt: number; deadline: number; attempts: number; status: CoordinationStatus; results: CoordinationResult[]; activity: CoordinationActivity[]; manualReplyApproval?: string; canComplete: boolean }
export interface CoordinationTask {
  id: string
  runId: string
  ownerProjectId: string
  title: string
  dependsOnTaskIds: string[]
  status: 'open' | 'done'
}
export interface CoordinationContractDraft {
  id: string
  version: string
  fromProjectId: string
  text: string
}
export interface CoordinationContract extends CoordinationContractDraft {
  approvedRecipientIds: string[]
}
export interface CoordinationSnapshot {
  projectId: string
  policies: DirectionalPolicy[]
  runApprovals: ReviewedPeer[]
  runs: CoordinationRun[]
  tasks: CoordinationTask[]
  contracts: CoordinationContract[]
}
/** Mutations return the requesting project's snapshot except for start, which returns the created run. */
export interface CoordinationApi {
  get(workspaceId: string, projectId: string): Promise<CoordinationSnapshot>
  setPolicy(workspaceId: string, policy: DirectionalPolicy): Promise<CoordinationSnapshot>
  start(workspaceId: string, input: StartCoordination): Promise<CoordinationRun>
  stop(workspaceId: string, projectId: string, runId: string): Promise<CoordinationSnapshot>
  submitReply(workspaceId: string, projectId: string, runId: string, input: { requestId: string; approval: string; text: string }): Promise<CoordinationSnapshot>
  complete(workspaceId: string, projectId: string, runId: string): Promise<CoordinationSnapshot>
  setTask(workspaceId: string, projectId: string, task: CoordinationTask): Promise<CoordinationSnapshot>
  draftContract(workspaceId: string, draft: CoordinationContractDraft): Promise<CoordinationSnapshot>
  approveContract(workspaceId: string, projectId: string, id: string, version: string, exactText: string, recipients: ReviewedPeer[]): Promise<CoordinationSnapshot>
}
