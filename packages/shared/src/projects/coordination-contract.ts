/** User-authorized coordination RPC contract. All calls are workspace-scoped. */
export const COORDINATION_CHANNELS = {
  get: 'projects:coordination:get', setPolicy: 'projects:coordination:setPolicy',
  start: 'projects:coordination:start', stop: 'projects:coordination:stop',
  setTask: 'projects:coordination:setTask', approveContract: 'projects:coordination:approveContract',
} as const
export interface DirectionalPolicy { fromProjectId: string; toProjectId: string; automation: boolean; contract: boolean }
export interface PeerBrief { projectId: string; text: string }
export interface CoordinationBudget { maxAttempts: number; durationMinutes: number }
export interface StartCoordination { hubProjectId: string; briefs: PeerBrief[]; budget?: Partial<CoordinationBudget> }
export type CoordinationStatus = 'running' | 'needs_review' | 'completed' | 'stopped' | 'expired'
export interface CoordinationResult { projectId: string; text: string }
export interface CoordinationActivity { at: number; kind: string; projectId?: string; detail?: string }
export interface CoordinationRun { id: string; hubProjectId: string; briefs: PeerBrief[]; budget: CoordinationBudget; startedAt: number; deadline: number; attempts: number; status: CoordinationStatus; results: CoordinationResult[]; activity: CoordinationActivity[] }
export interface CoordinationTask { id: string; projectId: string; text: string; status: 'open' | 'done' }
export interface CoordinationContract { id: string; fromProjectId: string; toProjectId: string; text: string; approvedText?: string }
export interface CoordinationSnapshot { policies: DirectionalPolicy[]; runs: CoordinationRun[]; tasks: CoordinationTask[]; contracts: CoordinationContract[] }
/** RPC positional arguments: get(workspaceId, hubProjectId); setPolicy(workspaceId, policy);
 * start(workspaceId, input); stop(workspaceId, runId); setTask(workspaceId, task);
 * approveContract(workspaceId, contractId, exactText). Mutations return the updated snapshot,
 * except start, which returns the created run. Invalid, unavailable and unauthorized requests reject. */
