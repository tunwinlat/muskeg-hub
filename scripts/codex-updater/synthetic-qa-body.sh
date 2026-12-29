export NO_COLOR=1
/usr/bin/bash -c 'exec -a offline_qa_identity_marker /usr/bin/sleep 15' & marker=$!
wait "$marker"
receipt=$(mktemp)
bun test packages/shared/src/agent/backend/codex/credential-sandbox.test.ts --test-name-pattern 'commands can.t read auth|both sandboxed profiles block Private|both profiles deny staged' 2>&1 | tee "$receipt"
if grep -Fq '[credential-sandbox.test] skipped:' "$receipt"; then exit 1; fi
grep -Fq 'commands can' "$receipt"
grep -Fq 'both sandboxed profiles block Private' "$receipt"
grep -Fq 'both profiles deny staged' "$receipt"
