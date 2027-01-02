import { isAbsolute } from 'node:path'
import { readWorkspaceRecoveryRegistrations } from '@craft-agent/shared/config/storage'
import type { NativeWorkspaceAuthority } from '@craft-agent/shared/agent/native'
import type { RequestContext } from '../transport'

type WorkspaceRegistration = { rootPath: string; epoch?: string }
type WorkspaceLifetime = Readonly<{ workspaceId: string; attachmentId: string; signal: AbortSignal }>
export type LocalNativeWorkspaceAuthority = NativeWorkspaceAuthority & { readonly registrationEpoch: string }

/** Derive authority from the authenticated socket and its embedded desktop owner. */
export function bindLocalNativeWorkspace(ctx: RequestContext,
  ownsLocalConnection: (ctx: RequestContext, workspaceId: string) => boolean,
  readRegistration: (id: string) => WorkspaceRegistration | undefined =
    id => readWorkspaceRecoveryRegistrations().find(entry => entry.id === id),
) {
  const { workspaceId, workspaceAttachment } = ctx
  if (ctx.authenticatedByCookie || ctx.webContentsId === null || !workspaceId || !workspaceAttachment) return
  return captureNativeWorkspaceAuthority({ workspaceId, attachmentId: workspaceAttachment.id, signal: workspaceAttachment.signal },
    () => ownsLocalConnection(ctx, workspaceId), readRegistration)
}

/** Bind a live server-owned lifetime to the current local workspace registration. */
export function captureNativeWorkspaceAuthority(lifetime: WorkspaceLifetime, isOwnerCurrent: () => boolean,
  readRegistration: (id: string) => WorkspaceRegistration | undefined,
  policyGeneration?: string,
): LocalNativeWorkspaceAuthority | undefined {
  const { workspaceId, attachmentId, signal } = lifetime
  try {
    if (!workspaceId || !attachmentId || signal.aborted || !isOwnerCurrent()) return
    const registration = readRegistration(workspaceId)
    if (!registration?.epoch || !isAbsolute(registration.rootPath) || signal.aborted) return
    const { rootPath: workspaceRoot, epoch } = registration
    const isCurrent = () => {
      try {
        if (signal.aborted || !isOwnerCurrent()) return false
        const current = readRegistration(workspaceId)
        return current?.epoch === epoch && current.rootPath === workspaceRoot && !signal.aborted
      } catch { return false }
    }
    return Object.freeze({ workspaceId, workspaceRoot, registrationEpoch: epoch,
      policyGeneration: policyGeneration ?? epoch, attachmentId, signal, isCurrent })
  } catch { return undefined }
}
