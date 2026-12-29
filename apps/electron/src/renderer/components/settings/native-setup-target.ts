/** Only an attachment emitted for the visible workspace may start native setup. */
export function nativeSetupAttachment(workspaceId: string | null | undefined, transport: { status: string; nativeSetupAttachment?: string; nativeSetupWorkspaceId?: string } | null): string | undefined {
  if (!workspaceId || transport?.status !== 'connected' || transport.nativeSetupWorkspaceId !== workspaceId) return undefined
  return transport.nativeSetupAttachment || undefined
}

export function isStaleNativeSetup(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'STALE_WORKSPACE_ATTACHMENT'
}

/** A reconnect, even to the same host, must retire the previous target. */
export function nativeSetupTargetMatches(target: { workspaceId: string; hostUrl: string; attachment: string }, workspaceId: string | null | undefined, hostUrl: string, attachment: string | undefined): boolean {
  return !!attachment && target.workspaceId === workspaceId && target.hostUrl === hostUrl && target.attachment === attachment
}
