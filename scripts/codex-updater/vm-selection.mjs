import { compare } from '../pi-updater/common.mjs';

// Only this exact reviewed pin has a qualified offline VM harness.
export function useQualifiedVM(mode, previous, version) {
  return mode === 'pull-request' && version === '0.180.0' && compare(version, previous) > 0;
}

export function hostedVMRequired(mode, previous, version, env = process.env) {
  return env.GITHUB_ACTIONS === 'true' && env.GITHUB_EVENT_NAME === 'pull_request'
    && useQualifiedVM(mode, previous, version);
}

export function requireHostedVM(mode, previous, version, env = process.env) {
  if (hostedVMRequired(mode, previous, version, env) && !env.CODEX_UPDATER_VM_HARNESS) {
    throw new Error('The qualified VM harness is required for this hosted PR');
  }
}
