/** Select a safe default only when the attached server advertises queue support. */
export function composerDelivery(
  explicit: 'queue' | 'steer' | undefined,
  isOrchestrator: boolean,
  isProcessing: boolean,
  supportsQueue: boolean,
): 'queue' | 'steer' | undefined {
  return explicit ?? (isOrchestrator && isProcessing && supportsQueue ? 'queue' : undefined)
}

/** Only offer steering for a plain draft on a server and provider that support it. */
export function canSteerComposer(input: {
  processing: boolean; orchestrator: boolean; capability: boolean; provider?: string
  text: string; attachmentCount: number; followUpCount: number; loadingCount: number
}): boolean {
  return input.processing && input.orchestrator && input.capability && input.provider === 'codex'
    && !!input.text.trim() && input.attachmentCount === 0 && input.followUpCount === 0
    && input.loadingCount === 0 && !input.text.includes('@')
    && !/^\/compact(?:\s|$)/i.test(input.text.trim())
    && !/^Read the plan at .+? and execute it\.?$/i.test(input.text.trim())
}
