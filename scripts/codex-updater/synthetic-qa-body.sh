export NO_COLOR=1
/usr/bin/bash -c 'exec -a offline_qa_identity_marker /usr/bin/sleep 15' & marker=$!
wait "$marker"
bun -e '
  import { resolveCodexRuntime } from "./packages/shared/src/agent/backend/codex/runtime-resolver.ts";
  const runtime = resolveCodexRuntime({});
  if (!runtime) throw new Error("Missing pinned Codex runtime");
  const result = Bun.spawnSync([runtime.executable, "--version"]);
  if (result.exitCode !== 0 || result.stdout.toString().trim() !== "codex-cli 0.180.0") throw new Error("Unexpected Codex runtime");
  console.log("Verified pinned Codex 0.180.0");
'
receipt=$(mktemp)
bun test packages/shared/src/agent/backend/codex/credential-sandbox.test.ts --test-name-pattern 'commands can.t read auth|both sandboxed profiles block Private|both profiles deny staged' 2>&1 | tee "$receipt"
if grep -Fq '[credential-sandbox.test] skipped:' "$receipt"; then exit 1; fi
for expected in \
  'safe (muskeg-explore): commands can' \
  'ask (muskeg-workspace): commands can' \
  'guarded (muskeg-workspace): commands can' \
  'both sandboxed profiles block Private' \
  'both profiles deny staged'; do
  grep -F '(pass)' "$receipt" | grep -Fq "$expected"
done
