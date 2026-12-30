import { readFileSync } from 'node:fs';

// Only the reviewed canonical PR and exact transition have a qualified harness.
export function useQualifiedVM(mode, previous, version, context) {
  return mode === 'pull-request' && previous === '0.177.1' && version === '0.180.0'
    && context?.repository === 'tunwinlat/muskeg-hub' && context?.number === 261;
}

export function hostedPRContext(env = process.env, readEvent = readFileSync) {
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'pull_request'
      || env.GITHUB_REPOSITORY !== 'tunwinlat/muskeg-hub') return undefined;
  const event = JSON.parse(readEvent(env.GITHUB_EVENT_PATH, 'utf8'));
  if (!Number.isSafeInteger(event.number) || event.number <= 0) throw new Error('Invalid hosted pull request context');
  return { repository: env.GITHUB_REPOSITORY, number: event.number };
}

export function requireHostedVM(mode, previous, version, env = process.env, readEvent = readFileSync) {
  if (useQualifiedVM(mode, previous, version, hostedPRContext(env, readEvent)) && !env.CODEX_UPDATER_VM_HARNESS) {
    throw new Error('The qualified VM harness is required for this hosted PR');
  }
}
