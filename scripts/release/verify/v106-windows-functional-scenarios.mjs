// Read-only preflight for the separate installed Windows functional smoke.
// The runner must independently witness the installed process, CDP target,
// disposable standard-user profile and egress boundary before calling this.
// This module does not select, approve, revoke, create sessions or send turns.
const ids = [
  'windows.picker.muse', 'windows.picker.antigravity', 'windows.approval.codex',
  'windows.public.execute', 'windows.standard.consent', 'windows.standard.execute',
  'windows.standard.one-use-ledger', 'windows.revocation.no-dispatch',
  'windows.stop.retirement', 'windows.strict.refusal-no-dispatch',
]

export function blockedFunctionalResults() {
  return ids.map(id => ({ id, status: 'blocked', evidence: 'Installed action and its required independent witnesses were not exercised.' }))
}

// Serialized as a fixed function by the runner; both arguments are CDP values.
// The runner witnesses the process, renderer and attachment before and after.
export async function candidateWindowsFunctionalPreflight(workspace, root) {
      const api = window.electronAPI;
      if (!api || typeof api.getTransportConnectionState !== 'function' || typeof api.getWindowWorkspace !== 'function' || typeof api.getWorkspaces !== 'function' || typeof api.windowsDirectTrust !== 'function' || typeof api.getWorkspacePrivacyPolicy !== 'function') return null;
      const before = await api.getTransportConnectionState(), token = before?.nativeSetupAttachment;
      const matches = s => s?.mode === 'local' && s.status === 'connected' && s.nativeSetupWorkspaceId === workspace && typeof token === 'string' && token.length > 0 && token.length <= 4096 && s.nativeSetupAttachment === token;
      if (!matches(before) || await api.getWindowWorkspace() !== workspace) return null;
      const workspaces = await api.getWorkspaces();
      if (!Array.isArray(workspaces) || workspaces.length > 10000 || workspaces.some(w => !w || w.remoteServer != null) || workspaces.filter(w => w.id === workspace && w.rootPath === root).length !== 1 || workspaces.filter(w => w.id === workspace).length !== 1) return null;
      const trust = await api.windowsDirectTrust(token, 'list');
      const policy = await api.getWorkspacePrivacyPolicy(token, workspace);
      if (!matches(await api.getTransportConnectionState()) || await api.getWindowWorkspace() !== workspace || !matches(await api.getTransportConnectionState())) return null;
      if (!Array.isArray(trust) || trust.length !== 3 || !Array.isArray(policy?.windowsDirect) || policy.windowsDirect.length > 10000 || typeof policy.strictAvailable !== 'boolean') return null;
      const names = ['codex', 'muse', 'antigravity'];
      if (!names.every(name => trust.filter(t => t && !Array.isArray(t) && Object.keys(t).every(k => k === 'provider' || k === 'executable') && t.provider === name && (t.executable === undefined || (typeof t.executable === 'string' && t.executable.length > 0 && t.executable.length <= 4096))).length === 1)) return null;
      const rows = policy.windowsDirect, keys = new Set();
      for (const r of rows) {
        if (!r || typeof r !== 'object' || Array.isArray(r) || !names.includes(r.provider) || typeof r.connectionSlug !== 'string' || !r.connectionSlug || r.connectionSlug.length > 256 || typeof r.model !== 'string' || !r.model || r.model.length > 256 || !['limited','unsupported'].includes(r.availability) || r.providerHistory !== true || r.outsideWorkspace !== true || typeof r.canCreatePublic !== 'boolean' || typeof r.canCreateStandard !== 'boolean' || (r.availability !== 'limited' && (r.canCreatePublic || r.canCreateStandard)) || (r.provider !== 'muse' && r.canCreateStandard) || (r.acknowledged !== undefined && typeof r.acknowledged !== 'boolean') || (r.acknowledgementToken !== undefined && (typeof r.acknowledgementToken !== 'string' || !r.acknowledgementToken || r.acknowledgementToken.length > 4096)) || ((r.acknowledged !== undefined || r.acknowledgementToken !== undefined) && (r.provider !== 'muse' || r.availability !== 'limited')) || (r.canCreateStandard && r.acknowledged !== true) || (r.reason !== undefined && typeof r.reason !== 'string')) return null;
        const key = JSON.stringify([r.provider, r.connectionSlug, r.model]); if (keys.has(key)) return null; keys.add(key);
      }
      return { approved: Object.fromEntries(names.map(name => [name, !!trust.find(t => t.provider === name).executable])), totalRoutes: rows.length, publicEligible: rows.filter(r => r.canCreatePublic).length, standardMuseEligible: rows.filter(r => r.provider === 'muse' && r.canCreateStandard && r.acknowledged === true).length, strictAvailable: policy.strictAvailable };
}

// The preflight status is separate from the overall functional verdict.
export async function observeWindowsFunctionalPreflight({ cdp, workspaceId, workspaceRoot } = {}) {
  const blocked = reason => ({ preflight: { status: 'blocked', evidence: reason }, results: blockedFunctionalResults() })
  if (!cdp || typeof cdp.call !== 'function' || typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 256 || typeof workspaceRoot !== 'string' || !workspaceRoot || workspaceRoot.length > 4096) return blocked('Missing witnessed CDP or exact disposable workspace identity.')
  let value
  try {
    value = await cdp.call('windows-functional-preflight', workspaceId, workspaceRoot)
  } catch { return blocked('Read-only trust or policy observation failed or the witnessed attachment changed.') }
  const names = ['codex', 'muse', 'antigravity']
  if (!value || !value.approved || Object.keys(value.approved).length !== 3 || !names.every(n => typeof value.approved[n] === 'boolean') || !['totalRoutes', 'publicEligible', 'standardMuseEligible'].every(k => Number.isSafeInteger(value[k]) && value[k] >= 0 && value[k] <= 10000) || value.publicEligible > value.totalRoutes || value.standardMuseEligible > value.totalRoutes || typeof value.strictAvailable !== 'boolean') return blocked('Read-only policy or stable local attachment was unavailable or malformed.')
  const snapshot = { approved: Object.fromEntries(names.map(name => [name, value.approved[name]])), totalRoutes: value.totalRoutes, publicEligible: value.publicEligible, standardMuseEligible: value.standardMuseEligible, strictAvailable: value.strictAvailable }
  return { preflight: { status: 'pass', evidence: 'Read-only trust and policy snapshot on the same local workspace attachment; runner must establish installed-process and disposable-profile identity. No functional action or dispatch was observed.', snapshot }, results: blockedFunctionalResults() }
}
