#!/bin/bash
# Lint guard: detect raw webContents.send() outside typed wrappers.
#
# Approved locations (matched by path, so a same-named file elsewhere is still checked):
#   - window-manager.ts: legacy handshake fallback in pushToWindow()
#   - browser-pane-manager.ts: toolbar scope (separate preload context, not in BroadcastEventMap)
#   - menu.ts: sendToRenderer (typed with MenuBroadcastChannel)
#   - renderer-transport/host.ts: the one guarded send() of the renderer RPC transport
#     (checks disposed/destroyed state and catches delivery errors)
#
# All other raw webContents.send() calls should use typed RpcServer.push() / pushTyped().
#
# Uses grep only, so it works without ripgrep.
# Optional first argument: directory to scan (default apps/electron/src/main/), used by the tests.

set -euo pipefail

SCAN_DIR="${1:-apps/electron/src/main/}"
APPROVED='/(window-manager|browser-pane-manager|menu)\.ts$|/renderer-transport/host\.ts$'

VIOLATIONS=$(grep -R -l -E 'webContents\.send\(' "$SCAN_DIR" \
  --include='*.ts' \
  --include='*.tsx' 2>/dev/null | grep -v -E "$APPROVED" || true)

if [ -n "${VIOLATIONS:-}" ]; then
  echo "ERROR: Raw webContents.send() found outside approved wrappers:"
  echo "$VIOLATIONS"
  echo ""
  echo "Use RpcServer.push()/pushTyped() and explicit PushTarget routing instead."
  echo "See apps/electron/src/main/handlers and apps/electron/src/transport/types.ts for typed dispatch patterns."
  exit 1
fi

echo "OK: No raw webContents.send() outside approved wrappers."
