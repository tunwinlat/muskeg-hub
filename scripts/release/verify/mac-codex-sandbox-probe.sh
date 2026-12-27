#!/usr/bin/env bash
set -euo pipefail

# Run only against the executable copied from the installed DMG. The caller keeps
# this receipt as evidence and supplies an isolated HOME and TMPDIR.
test "$(uname -s)" = Darwin
: "${CRAFT_CODEX_BINARY:?Set CRAFT_CODEX_BINARY to the installed Codex executable}"
: "${1:?Pass an absolute evidence log path}"
log=$1
case "$log" in /*) ;; *) echo 'Evidence log path must be absolute' >&2; exit 1;; esac
test -x "$CRAFT_CODEX_BINARY"
export CRAFT_TEST_INSTALLED_CODEX=1
export NO_COLOR=1

bun test packages/shared/src/agent/backend/codex/credential-sandbox.test.ts \
  2>&1 | awk '/^\(pass\)|^\(fail\)|^\(skip\)/ { sub(/ \[[^]]*\]$/, ""); print; fflush() }' | tee "$log"

# Bun can exit zero when tests are skipped. Require each actual pass explicitly.
for marker in \
  '(pass) installed macOS Codex probe prerequisites' \
  '(pass) #20 credential protection, live against the bundled Codex (darwin) > safe (muskeg-explore): commands' \
  '(pass) #20 credential protection, live against the bundled Codex (darwin) > ask (muskeg-workspace): commands' \
  '(pass) #20 credential protection, live against the bundled Codex (darwin) > guarded (muskeg-workspace): commands' \
  '(pass) #20 credential protection, live against the bundled Codex (darwin) > both sandboxed profiles block Private file reads and listings, including aliases' \
  '(pass) #20 credential protection, live against the bundled Codex (darwin) > both profiles deny staged upload writes and allow ordinary plans writes' \
  '(pass) #20 credential protection, live against the bundled Codex (darwin) > known residual, by design: Execute (no sandbox) can read auth.json' \
  "(pass) #20 credential protection, live against the bundled Codex (darwin) > a thread started with Craft's config applies its profile, and CODEX_HOME is not in command envs"; do
  grep -F -- "$marker" "$log" >/dev/null || { echo "Missing required pass marker: $marker" >&2; exit 1; }
done
