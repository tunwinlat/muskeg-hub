#!/usr/bin/env bash
set -euo pipefail
umask 077
root=/root/muskeg-product-handoff

if [[ "$1" == prepare ]]; then
  mkdir -m 700 "$root"
  cd "$root"
  mkdir product bun home config
  tar -xf "$2" -C product
  tar -xf "$3" -C bun
  cp "$4" fixture.test.ts
  test "$(bun/package/bin/bun --version)" = 1.3.10
  export HOME="$root/home"
  (cd product && "$root/bun/package/bin/bun" install --frozen-lockfile > "$root/install.log" 2>&1)
  python3 -c '
import json, pathlib, secrets, socket
p = pathlib.Path.cwd()
workspaces = []
for ident, name in [("fixture", "Remote Fixture"), ("other", "Other Fixture")]:
    folder = p / ident
    folder.mkdir()
    workspace = dict(id=ident, slug=ident, name=name, rootPath=str(folder), createdAt=1, updatedAt=1)
    (folder / "config.json").write_text(json.dumps(workspace))
    workspaces.append(workspace)
(p / "config/config.json").write_text(json.dumps(dict(workspaces=workspaces, activeWorkspaceId="fixture", llmConnections=[], setupDeferred=True)))
(p / "token").write_text(secrets.token_hex(32))
with socket.socket() as s:
    s.bind(("127.0.0.1", 0))
    (p / "port").write_text(str(s.getsockname()[1]))
'
  exit
fi

if [[ "$1" == diagnose ]]; then
  cd "$root"
  python3 -c '
import json, pathlib, re
p = pathlib.Path("server.log")
text = p.read_text(errors="replace") if p.exists() else ""
checks = {
    "logCreated": p.exists(),
    "reportedListening": bool(re.search(r"^CRAFT_SERVER_URL=wss://127[.]0[.]0[.]1:", text, re.M)),
    "testNotFound": bool(re.search(r"No tests|did not match", text, re.I)),
    "moduleError": bool(re.search(r"Cannot find (?:module|package)|Could not resolve", text, re.I)),
    "addressInUse": "EADDRINUSE" in text,
    "permissionError": "EACCES" in text,
    "tlsError": bool(re.search(r"TLS requires|PEM routines", text, re.I)),
    "testFailed": bool(re.search(r"\b[1-9][0-9]* fail\b|^\(fail\)", text, re.M)),
    "exception": bool(re.search(r"^(?:Error:|error:|TypeError:)", text, re.M)),
}
print(json.dumps(checks))
'
  exit
fi

test "$1" = serve
cd "$root/product"
export HOME="$root/home" TMPDIR="$root/home" CRAFT_CONFIG_DIR="$root/config"
export CRAFT_SERVER_TOKEN="$(cat "$root/token")" CRAFT_PRINT_SERVER_TOKEN=0 CRAFT_HEALTH_PORT=0
export CRAFT_RPC_HOST=127.0.0.1 CRAFT_RPC_PORT="$(cat "$root/port")"
export CRAFT_RPC_TLS_CERT=/root/muskeg-wss-preflight/server.pem CRAFT_RPC_TLS_KEY=/root/muskeg-wss-preflight/server.key
export CRAFT_NATIVE_AGENT_MANAGEMENT_WORKSPACE=fixture QA_HANDOFF_WORKSPACE=fixture
export QA_PRODUCT_ROOT="$root/product" QA_HANDOFF_EVIDENCE="$root/events.jsonl"
exec "$root/bun/package/bin/bun" test "$root/fixture.test.ts" > "$root/server.log" 2>&1
