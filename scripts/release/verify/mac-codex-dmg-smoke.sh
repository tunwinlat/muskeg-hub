#!/bin/bash
# Run only in a disposable, signed-out macOS GUI account.
set -euo pipefail
umask 077

dmg=${1:?DMG required}
arch=${2:?Architecture required}
root=${3:?New scratch directory required}
version=${4:?Expected app version required}
test "$(uname -s)" = Darwin
case "$arch:$(uname -m)" in arm64:arm64|x64:x86_64) ;; *) exit 2 ;; esac
test -f "$dmg"
mkdir "$root"
root=$(cd "$root" && pwd -P)
mkdir "$root/mount" "$root/home" "$root/tmp" "$root/profile" "$root/install" "$root/workspace"
attached=0
pid=''
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  if [[ "$attached" = 1 ]]; then hdiutil detach "$root/mount" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
hdiutil attach -readonly -nobrowse -mountpoint "$root/mount" "$dmg"
attached=1
app="$root/install/Muskeg Hub.app"
ditto "$root/mount/Muskeg Hub.app" "$app"
hdiutil detach "$root/mount"
attached=0
codesign --verify --deep --strict "$app"
plist="$app/Contents/Info.plist"
test "$(plutil -extract CFBundleIdentifier raw "$plist")" = ca.pocotech.muskeg-hub
test "$(plutil -extract CFBundleShortVersionString raw "$plist")" = "$version"
exe="$app/Contents/MacOS/Muskeg Hub"
test "$(lipo -archs "$exe")" = "$(uname -m)"
printf 'bundle_identity=pass\n' >> "$RUNNER_TEMP/private-receipt/installed-smoke.txt"

port=9223
if lsof -nP -iTCP:"$port" -sTCP:LISTEN | grep -q .; then exit 1; fi
env -i HOME="$root/home" TMPDIR="$root/tmp" PATH=/usr/bin:/bin:/usr/sbin:/sbin \
  CRAFT_CONFIG_DIR="$root/config" MUSKEG_DISABLE_UPDATES=1 \
  "$exe" "--user-data-dir=$root/profile" "--remote-debugging-address=127.0.0.1" "--remote-debugging-port=$port" &
pid=$!
helper="$(dirname "$0")/cdp.mjs"
node "$helper" "$port" wait-ready 120
test "$(node "$helper" "$port" version)" = "$version"
printf 'installed_app_launch=pass\n' >> "$RUNNER_TEMP/private-receipt/installed-smoke.txt"
node "$helper" "$port" codex-runtime ready
printf 'signed_out_codex_status=pass\n' >> "$RUNNER_TEMP/private-receipt/installed-smoke.txt"
node "$helper" "$port" codex-mac-refusal "$root/workspace"
printf 'mac_execution_refusal=pass\n' >> "$RUNNER_TEMP/private-receipt/installed-smoke.txt"
