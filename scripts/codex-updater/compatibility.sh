#!/usr/bin/env bash
set -euo pipefail

# Give the tests loopback for synthetic provider fixtures. There is no external interface.
if [[ "${1:-}" != --offline ]]; then
  version=$1
  test_tmp=$(mktemp -d)
  trap 'rm -rf -- "$test_tmp"' EXIT
  mkdir "$test_tmp/home"
  offline=(/usr/bin/env -i "PATH=$PATH" HOME=/tmp/home TMPDIR=/tmp LANG=C.UTF-8
    /usr/bin/bash -ec 'cd -- "$1"; shift; exec "$@"' bash "$PWD" /usr/bin/bash "$0" --offline "$version" "$(/usr/bin/id -u)" "$(/usr/bin/id -g)")
  # The host checkout and runner outputs are read-only to candidate code. A fresh
  # PID namespace hides runner processes; /tmp is the only writable test storage.
  /usr/bin/sudo -n /usr/bin/env -i /usr/bin/unshare --net -- /usr/bin/bash -ec '
    /usr/sbin/ip link set lo up
    temp=$1 uid=$2 gid=$3
    shift 3
    exec /usr/bin/bwrap --die-with-parent --unshare-pid \
      --cap-drop ALL --cap-add CAP_SETUID --cap-add CAP_SETGID --cap-add CAP_SETPCAP --ro-bind / / --chdir / --dev /dev --proc /proc \
      --tmpfs /run --bind "$temp" /tmp -- \
      /usr/bin/setpriv --reuid "$uid" --regid "$gid" --clear-groups \
        --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs "$@"
  ' /usr/bin/bash "$test_tmp" "$(/usr/bin/id -u)" "$(/usr/bin/id -g)" "${offline[@]}"
  exit
fi

/usr/bin/python3 -I scripts/codex-updater/offline-control.py "$3" "$4"
export NO_COLOR=1
bun -e 'import { ensureConfigDir } from "./packages/shared/src/config/storage.ts"; ensureConfigDir();'
version=$2
actual=$(bun -e '
  import { resolveCodexRuntime } from "./packages/shared/src/agent/backend/codex/runtime-resolver.ts";
  const runtime = resolveCodexRuntime({});
  if (!runtime) throw new Error("Missing bundled Codex runtime");
  const result = Bun.spawnSync([runtime.executable, "--version"]);
  if (result.exitCode !== 0) throw new Error("Bundled Codex version probe failed");
  console.log(result.stdout.toString().trim());
')
[[ "$actual" == "codex-cli $version" ]]

agent=packages/shared/src/agent
codex="$agent/backend/codex"
for test in "$codex/app-server-client.test.ts" "$codex/session-client.test.ts" \
    "$agent/__tests__/native-codex-agent.test.ts" \
    packages/server-core/src/sessions/midstream-queue.test.ts; do
  bun test "$test"
done

# The real app-server must start and run the readable sandbox control. A skip is a failed gate.
receipt=$(mktemp)
trap 'rm -f -- "$receipt"' EXIT
bun test "$codex/credential-sandbox.test.ts" 2>&1 | tee "$receipt"
if grep -Eq '\[credential-sandbox\.test\] skipped:|[1-9][0-9]* skip' "$receipt"; then
  echo 'Codex app-server permission tests did not all execute' >&2
  exit 1
fi
