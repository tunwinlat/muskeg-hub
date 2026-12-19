// Source-level check of the Pi extended-context override (config/pi-context-overrides.ts).
//
// For EVERY model id in the override map (not a hard-coded pair) it checks that:
//   - the pi-ai catalog still lists the id and was not mutated (no vendor patch on pi-ai any more),
//   - the picker entry (models-pi.ts) and the worker's resolved model (pi-agent-server resolvePiModel)
//     agree on the context window, and that window is the override when the gate is on, the catalog's when off,
//   - the worker's output limit is the catalog's (the override only moves the context window).
// Ids in the map that the catalog no longer lists are reported as stale entries and fail the run.
//
// Usage (repo root):
//   bun scripts/check-codex-context.mjs                                  # gate off: catalog windows
//   CRAFT_CODEX_EXTENDED_CONTEXT=1 bun scripts/check-codex-context.mjs   # gate on: extended windows
//
// NOT checked here: that the ChatGPT backend actually accepts a request larger than the catalog's
// 272k window for each id. That needs a signed-in account and real requests, so it stays a manual
// check (see "Live check" below). If the backend rejects a size, drop that id from the map in
// packages/shared/src/config/pi-context-overrides.ts, or compaction triggers too late and turns fail
// with context-length errors.
//
// Live check (needs the user's ChatGPT sign-in): for each id, start a Pi session on `openai-codex/<id>`
// with CRAFT_CODEX_EXTENDED_CONTEXT=1 and send one prompt of ~300k tokens; the turn must complete.
import { getModels } from '@earendil-works/pi-ai/compat';
import { getPiModelsForAuthProvider } from '../packages/shared/src/config/models-pi.ts';
import {
  CODEX_EXTENDED_CONTEXT_ENV,
  getPiContextOverrides,
} from '../packages/shared/src/config/pi-context-overrides.ts';
import { resolvePiModel } from '../packages/pi-agent-server/src/model-resolution.ts';
import { compactionReserveFor } from '../packages/pi-agent-server/src/session-settings.ts';

const gateOn = process.env[CODEX_EXTENDED_CONTEXT_ENV] === '1';
const failures = [];
const rows = [];

for (const [provider, ids] of Object.entries(getPiContextOverrides())) {
  const catalog = getModels(provider);
  const picker = getPiModelsForAuthProvider(provider);
  const registry = { find: (p, id) => catalog.find(m => m.id === id && m.provider === p) };
  for (const [id, window] of Object.entries(ids)) {
    const entry = catalog.find(m => m.id === id);
    if (!entry) {
      failures.push(`${provider}/${id}: in the override map but not in the pi-ai catalog (stale entry)`);
      continue;
    }
    const worker = resolvePiModel(registry, id, provider);
    const visible = picker.find(m => m.id === `pi/${id}`);
    const expected = gateOn && entry.contextWindow < window ? window : entry.contextWindow;
    if (!worker || !visible) {
      failures.push(`${provider}/${id}: not resolvable (worker: ${!!worker}, picker: ${!!visible})`);
      continue;
    }
    if (worker.contextWindow !== visible.contextWindow) failures.push(`${provider}/${id}: picker ${visible.contextWindow} != worker ${worker.contextWindow}`);
    if (worker.contextWindow !== expected) failures.push(`${provider}/${id}: window ${worker.contextWindow}, expected ${expected} (gate ${gateOn ? 'on' : 'off'})`);
    if (worker.maxTokens !== entry.maxTokens) failures.push(`${provider}/${id}: output limit ${worker.maxTokens} != catalog ${entry.maxTokens}`);
    rows.push({
      id: `${provider}/${id}`,
      catalog: entry.contextWindow,
      window: worker.contextWindow,
      output: worker.maxTokens,
      compactAtExample: worker.contextWindow - compactionReserveFor(worker.contextWindow, 16384, undefined),
    });
  }
}

console.log(`extended context gate: ${gateOn ? 'on' : 'off'}`);
console.table(rows);
if (failures.length) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`ok: ${rows.length} overridden ids checked. Backend acceptance of the extended window is a live check (see header).`);
