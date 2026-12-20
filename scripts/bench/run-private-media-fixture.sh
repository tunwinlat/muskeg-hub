#!/usr/bin/env bash
# Run from the repository root inside a host benchmark lock.
set -euo pipefail
fixture=$(realpath "$1")
run=$(realpath -m "$2")
client=$3
port=$4
cdp=$5
repo=$PWD
bun=$(command -v bun)
[[ -f "$fixture/.bench-fixture" && ! -e "$run" ]]
umask 077
mkdir -p "$run/home" "$run/xdg-runtime" "$run/tmp" "$run/client-config"
echo "$fixture" > "$run/fixture"
common=(env -i "PATH=$PATH" "LANG=C.UTF-8" "HOME=$run/home" "TMPDIR=${TMPDIR:-$run/tmp}"
  "XDG_CONFIG_HOME=$run/xdg-config" "XDG_DATA_HOME=$run/xdg-data"
  "XDG_CACHE_HOME=$run/xdg-cache" "XDG_RUNTIME_DIR=$run/xdg-runtime")
token=synthetic-private-media-benchmark-token
"${common[@]}" CRAFT_CONFIG_DIR="$fixture" CRAFT_RPC_HOST=127.0.0.1 CRAFT_RPC_PORT="$port" \
  CRAFT_SERVER_TOKEN="$token" CRAFT_WEBUI_PASSWORD="$token" CRAFT_WEBUI_DIR="$repo/apps/webui/dist" \
  CRAFT_RESOURCES_PATH="$repo/apps/electron/resources" BENCH_PROCESSING="${BENCH_PROCESSING:-}" \
  BENCH_EXPIRE_RECONNECT="${BENCH_EXPIRE_RECONNECT:-}" \
  "$bun" --preload ./scripts/bench/trace-private-media-server.ts packages/server/src/index.ts > "$run/server.log" 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null || true' EXIT
for ((attempt=0; attempt<150; attempt++)); do
  if curl -fsS "http://127.0.0.1:$port/login" >/dev/null 2>&1; then break; fi
  kill -0 "$server"
  sleep 0.1
done
printf '%s\n' "$server" > "$run/server.pid"
flags=(--remote-debugging-address=127.0.0.1 "--remote-debugging-port=$cdp"
  "--user-data-dir=$run/profile" --disable-background-networking --disable-sync --no-first-run
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost')
case "$client" in
  web)
    "${common[@]}" chromium "${flags[@]}" --headless=new --window-size=1366,900 \
      "http://127.0.0.1:$port/login" > "$run/client.log" 2>&1 ;;
  electron)
    "${common[@]}" CRAFT_CONFIG_DIR="$run/client-config" MUSKEG_DISABLE_UPDATES=1 \
      CRAFT_SERVER_URL="ws://127.0.0.1:$port" CRAFT_SERVER_TOKEN="$token" CRAFT_WORKSPACE_ID=bench-ws-0001 \
      xvfb-run -a -s '-screen 0 1366x900x24' "${ELECTRON_BINARY:-$repo/node_modules/electron/dist/electron}" \
      "${flags[@]}" "$repo/apps/electron" > "$run/client.log" 2>&1 ;;
  *) exit 2 ;;
esac
