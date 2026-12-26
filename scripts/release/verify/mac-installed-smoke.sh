#!/bin/bash
# Run only in a disposable, signed-out macOS GUI account on a native runner.
set -euo pipefail
if [ "$#" -ne 4 ]; then
  echo 'usage: mac-installed-smoke.sh DMG arm64|x64 NEW_EVIDENCE_DIR CDP_PORT' >&2; exit 2
fi
dmg=$1 arch=$2 evidence=$3 port=$4
[ "$(uname -s)" = Darwin ] || { echo 'macOS required' >&2; exit 2; }
case "$arch:$(uname -m)" in arm64:arm64|x64:x86_64) ;; *) echo 'Native runner architecture mismatch' >&2; exit 2;; esac
[[ "$port" =~ ^[0-9]+$ ]] && [ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || exit 2
[ -f "$dmg" ] && [ ! -e "$evidence" ] || { echo 'DMG must exist and evidence directory must be new' >&2; exit 2; }
node_path=$(command -v node)
"$node_path" -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
mkdir -p "$evidence"
evidence=$(cd "$evidence" && pwd -P)
mount="$evidence/mount"
mkdir "$mount" "$evidence/home" "$evidence/profile" "$evidence/temp" "$evidence/install"
mkdir "$evidence/home/.ssh"
printf 'synthetic file smoke marker\n' > "$evidence/home/smoke-readable.txt"
printf 'synthetic protected marker\n' > "$evidence/home/.ssh/config"
ln -s "$evidence/home/.ssh/config" "$evidence/home/smoke-protected-link"
attached=0
pid=''
cleanup() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  if [ "$attached" = 1 ]; then hdiutil detach "$mount" >> "$evidence/install.log" 2>&1 || echo 'Detach failed; runner cleanup required' >&2; fi
}
trap cleanup EXIT
shasum -a 256 "$dmg" > "$evidence/dmg.sha256"
sw_vers > "$evidence/system.txt"
uname -m >> "$evidence/system.txt"
hdiutil attach -readonly -nobrowse -mountpoint "$mount" "$dmg" > "$evidence/install.log"
attached=1
app="$mount/Muskeg Hub.app"
[ -d "$app" ] || { echo 'Expected app missing from DMG' >&2; exit 1; }
ditto "$app" "$evidence/install/Muskeg Hub.app"
hdiutil detach "$mount" >> "$evidence/install.log"
attached=0
app="$evidence/install/Muskeg Hub.app"
exe="$app/Contents/MacOS/Muskeg Hub"
[ -x "$exe" ] || exit 1
file "$exe" > "$evidence/architecture.txt"
native=$arch; [ "$arch" != x64 ] || native=x86_64
lipo "$exe" -verify_arch "$native"
"$node_path" "$(dirname "$0")/mac-pi-loopback.mjs" "$app" "$evidence/pi" | tee "$evidence/pi.log"
if lsof -nP -iTCP:"$port" -sTCP:LISTEN | grep -q .; then
  echo 'CDP port already in use' >&2; exit 1
fi
helper="$(dirname "$0")/cdp.mjs"
launch() {
  local run=$1
  # env -i prevents inherited provider credentials and runtime overrides from entering the app.
  env -i HOME="$evidence/home" TMPDIR="$evidence/temp" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
    CRAFT_CONFIG_DIR="$evidence/config" \
    "$exe" "--user-data-dir=$evidence/profile" "--remote-debugging-port=$port" \
    > "$evidence/app-$run.stdout.log" 2> "$evidence/app-$run.stderr.log" &
  pid=$!
  "$node_path" "$helper" "$port" wait-ready 120 | tee "$evidence/ready-$run.log"
}
launch first
"$node_path" "$helper" "$port" assert-mac-update-gate | tee "$evidence/update-gate-first.log"
"$node_path" "$helper" "$port" version | tee "$evidence/version.log"
"$node_path" "$(dirname "$0")/mac-file-smoke.mjs" "$port" "$evidence/home" | tee "$evidence/file-smoke.log"
"$node_path" "$helper" "$port" codex-runtime ready | tee "$evidence/codex.log"
"$node_path" "$helper" "$port" seed "$evidence/seed.json" "$evidence/home" | tee "$evidence/seed.log"
"$node_path" "$(dirname "$0")/mac-workspace-smoke.mjs" "$port" create "$evidence/seed.json" | tee "$evidence/workspace-create.log"
"$node_path" "$(dirname "$0")/mac-chat-loopback.mjs" "$port" turn "$evidence/seed.json" "$evidence/chat-receipt.json" | tee "$evidence/chat-turn.log"
kill "$pid"
wait "$pid" || true
pid=''
launch restart
"$node_path" "$helper" "$port" assert-mac-update-gate | tee "$evidence/update-gate-restart.log"
"$node_path" "$helper" "$port" assert-seed "$evidence/seed.json" | tee "$evidence/seed-restart.log"
"$node_path" "$(dirname "$0")/mac-workspace-smoke.mjs" "$port" verify "$evidence/seed.json" | tee "$evidence/workspace-restart.log"
"$node_path" "$(dirname "$0")/mac-chat-loopback.mjs" "$port" verify "$evidence/seed.json" "$evidence/chat-receipt.json" | tee "$evidence/chat-restart.log"

# The dedicated updater log records the actual gate selected at launch.
update_log="$evidence/config/logs/auto-update.log"
grep -q "In-app updates unsupported (platform:" "$update_log"
if grep -Eq "In-app updates enabled|electron-updater configured|Checking for updates on launch" "$update_log"; then
  echo "Unexpected updater activity" >&2; exit 1
fi
