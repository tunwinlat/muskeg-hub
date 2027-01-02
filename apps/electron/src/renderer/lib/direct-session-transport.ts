import { nativeSetupAttachment } from '@/components/settings/native-setup-target'

type SessionTarget = { id: string; workspaceId: string; windowsDirectRoute?: unknown }

/** The route is a server-owned selection, not a renderer grant. */
export function isDirectSession(session: unknown): boolean {
  return !!session && typeof session === 'object' && 'windowsDirectRoute' in session && session.windowsDirectRoute != null
}

export async function directSessionAttachment(workspaceId: string): Promise<string> {
  const state = await window.electronAPI.getTransportConnectionState()
  const attachment = state.mode === 'local' ? nativeSetupAttachment(workspaceId, state) : undefined
  if (!attachment) throw new Error('The desktop workspace attachment is unavailable')
  return attachment
}

export async function cancelSessionProcessing(session: SessionTarget, silent?: boolean): Promise<void> {
  if (!isDirectSession(session)) return window.electronAPI.cancelProcessing(session.id, silent)
  const attachment = await directSessionAttachment(session.workspaceId)
  return window.electronAPI.cancelProcessingDirect(attachment, session.id, silent)
}
