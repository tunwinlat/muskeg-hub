#!/usr/bin/env bash
# Run on a disposable Linux GUI host with Node 22+, iproute2 and FUSE 3.
# xvfb-run -a bash v106-installed-acceptance.sh <AppImage> <sha256> <commit> <run-id> <artifact-id> <new-evidence-dir> [port]
# V106_APPIMAGE_MODE=extract-and-run explicitly opts into an outer launch smoke without FUSE.
# Only result.json is intended for sharing. Local callers supply the Release run/artifact binding.
set -euo pipefail
umask 077

if [[ ${1:-} == --candidate ]]; then
  shift
  exec bash "$(dirname -- "${BASH_SOURCE[0]}")/v106-installed-acceptance-candidate.sh" "$@"
fi

if (( $# < 6 || $# > 7 )); then
  echo 'Expected AppImage, SHA-256, commit, Release run ID, artifact ID, new evidence directory and optional port.' >&2
  exit 2
fi
package=$1 expected_hash=${2,,} source_sha=${3,,} release_run=$4 artifact_id=$5 evidence=$6 port=${7:-9337}
mode=${V106_APPIMAGE_MODE:-direct-fuse}
if [[ ! $expected_hash =~ ^[a-f0-9]{64}$ || ! $source_sha =~ ^[a-f0-9]{40}$ ||
      ! $release_run =~ ^[1-9][0-9]*$ || ! $artifact_id =~ ^[1-9][0-9]*$ ||
      ! $port =~ ^[1-9][0-9]{3,4}$ ]] || (( port < 1024 || port > 65535 )); then
  echo 'Invalid package identity or port.' >&2
  exit 2
fi
if [[ $mode != direct-fuse && $mode != extract-and-run ]]; then
  echo 'V106_APPIMAGE_MODE must be direct-fuse or extract-and-run.' >&2
  exit 2
fi
if [[ $(uname -s) != Linux || $(uname -m) != x86_64 || $EUID == 0 ||
      ! ${DISPLAY:-} =~ ^:[0-9]+$ || ! -f ${XAUTHORITY:-} ]]; then
  echo 'Use a non-root Linux x86_64 account with a dedicated authenticated Xvfb display.' >&2
  exit 2
fi
if [[ ! -f $package || ${package##*/} != Muskeg-Hub-x86_64.AppImage ]]; then
  echo 'Expected the canonical Release AppImage.' >&2
  exit 2
fi
node_path=$(command -v node)
env -i "$node_path" -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
ulimit -c 0
temp_root=${TMPDIR:-/tmp}
if [[ $temp_root != /* || ${#temp_root} -gt 54 ]]; then
  echo 'Set TMPDIR to a short absolute path for Chromium Unix sockets.' >&2
  exit 2
fi
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
mkdir -- "$evidence"
evidence=$(realpath -- "$evidence")
scratch=$evidence/scratch
short_temp=
app_pid=
phase=package-verification
hash=
mount_type=
mount_target=
status=failed
cleanup=pass

group_live() {
  ps -eo pgid=,stat= | awk -v group="$app_pid" '$1 == group && $2 !~ /^Z/ { alive = 1 } END { exit !alive }'
}

finish() {
  local body_exit=$?
  trap - EXIT
  set +e
  if [[ -n $app_pid ]]; then
    if group_live; then kill -TERM -- "-$app_pid" 2>/dev/null; fi
    for (( attempt=0; attempt<40; attempt++ )); do
      group_live || break
      sleep 0.25
    done
    if group_live; then
      kill -KILL -- "-$app_pid" 2>/dev/null
      for (( attempt=0; attempt<20; attempt++ )); do
        group_live || break
        sleep 0.25
      done
    fi
    if group_live || kill -0 "$app_pid" 2>/dev/null; then
      cleanup=failed
    else
      wait "$app_pid" 2>/dev/null
    fi
  fi
  if [[ -n $mount_target ]] && findmnt -n -M "$mount_target" > /dev/null; then cleanup=failed; fi
  if [[ $cleanup == pass && -d $scratch ]]; then
    timeout --kill-after=3 30 rm -rf --one-file-system -- "$scratch" || cleanup=failed
    [[ ! -e $scratch ]] || cleanup=failed
  fi
  if [[ $cleanup == pass && -n $short_temp ]]; then
    timeout --kill-after=3 30 rm -rf --one-file-system -- "$short_temp" || cleanup=failed
  fi
  if (( body_exit != 0 )) || [[ $cleanup == failed ]]; then status=failed; fi
  env -i "$node_path" -e '
    const [status, phase, cleanup, sourceSha, releaseRunId, releaseArtifactId, expectedSha256,
      observedSha256, launchMode, fuseType, osCaption, kernel, effectiveUid] = process.argv.slice(1)
    console.log(JSON.stringify({
      schema: "v106-installed-acceptance/v1",
      status, phase, cleanup, evidenceClass: "installed-local-setup-only",
      packageName: "Muskeg-Hub-x86_64.AppImage", expectedSha256, observedSha256: observedSha256 || null,
      sourceSha, releaseRunId, releaseArtifactId, sourceBinding: "supplied inputs; see Release metadata verification",
      os: { platform: "linux", caption: osCaption, kernel, architecture: "x86_64", effectiveUid: Number(effectiveUid) },
      launch: { mode: launchMode, fuseType: fuseType || null, chromiumSandbox: "disabled for baseline smoke" },
      providerAcceptance: "not exercised", version: status === "passed" ? "1.0.6" : null
    }, null, 2))
  ' "$status" "$phase" "$cleanup" "$source_sha" "$release_run" "$artifact_id" "$expected_hash" "$hash" \
    "$mode" "$mount_type" "$( (. /etc/os-release && printf '%s' "$PRETTY_NAME") 2>/dev/null || echo unknown)" \
    "$(uname -r)" "$EUID" > "$evidence/result.json" || exit 1
  cat "$evidence/result.json"
  if [[ $status == passed ]]; then exit 0; fi
  exit 1
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

mkdir -- "$scratch"
mkdir -- "$scratch"/{home,config,cache,state,data,runtime,profile}
staged=$scratch/Muskeg-Hub-x86_64.AppImage
install -m 0700 -- "$package" "$staged"
hash=$(sha256sum -- "$staged")
hash=${hash%% *}
[[ $hash == "$expected_hash" ]]
if [[ $mode == direct-fuse ]]; then [[ -c /dev/fuse ]] && command -v fusermount3 >/dev/null; fi

phase=owned-local-launch
[[ -z $(ss -H -ltnp "sport = :$port") ]]
short_temp=$(mktemp -d -- "$temp_root/mh.XXXXXXXX")
app_args=(--remote-debugging-address=127.0.0.1 "--remote-debugging-port=$port" "--user-data-dir=$scratch/profile")
if [[ $mode == extract-and-run ]]; then app_args=(--appimage-extract-and-run "${app_args[@]}"); fi
clean_env=(env -i PATH=/usr/bin:/bin HOME="$scratch/home" XDG_CONFIG_HOME="$scratch/config"
  XDG_CACHE_HOME="$scratch/cache" XDG_STATE_HOME="$scratch/state" XDG_DATA_HOME="$scratch/data"
  XDG_RUNTIME_DIR="$scratch/runtime" TMPDIR="$short_temp" DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY"
  CRAFT_CONFIG_DIR="$scratch/hub-config" MUSKEG_DISABLE_UPDATES=1 ELECTRON_DISABLE_SANDBOX=1)
(
  cd -- "$scratch"
  exec "${clean_env[@]}" setsid "$staged" "${app_args[@]}"
) > "$evidence/app-private.log" 2>&1 < /dev/null &
app_pid=$!

for (( attempt=0; attempt<120; attempt++ )); do
  kill -0 "$app_pid" 2>/dev/null
  listeners=$(ss -H -ltnp "sport = :$port")
  [[ -z $listeners ]] || break
  sleep 0.5
done
require_owned_listener() {
  local listeners local_address owner
  kill -0 "$app_pid" 2>/dev/null
  listeners=$(ss -H -ltnp "sport = :$port")
  [[ -n $listeners && $listeners != *$'\n'* ]]
  read -r _ _ _ local_address _ owner <<< "$listeners"
  [[ $local_address == "127.0.0.1:$port" && $owner =~ pid=([0-9]+), ]]
  listener_pid=${BASH_REMATCH[1]}
  [[ $(ps -o pgid= -p "$listener_pid" | tr -d ' ') == "$app_pid" ]]
}
require_owned_listener
if [[ $mode == direct-fuse ]]; then
  exe=$(readlink -- "/proc/$listener_pid/exe")
  mount_type=$(findmnt -n -T "$exe" -o FSTYPE)
  mount_target=$(findmnt -n -T "$exe" -o TARGET)
  [[ $mount_type == fuse* ]]
fi

phase=local-renderer-setup
require_owned_listener
"${clean_env[@]}" timeout --kill-after=5 100 "$node_path" "$here/cdp.mjs" "$port" wait-ready 45 > "$evidence/ready-private.log" 2>&1
expression='(async () => { const api = window.electronAPI; const info = await api.getUpdateInfo();
  return Array.isArray(await api.getWorkspaces()) && info.currentVersion === "1.0.6" &&
    info.updatesSupported === false && info.unsupportedReason === "disabled" })()'
require_owned_listener
setup=$("${clean_env[@]}" timeout --kill-after=5 45 "$node_path" "$here/cdp.mjs" "$port" eval "$expression" 2> "$evidence/setup-private.log")
[[ $setup == true ]]
phase=local-attachment-assertions
qa_seed=$scratch/qa-seed.json
qa_receipt=$evidence/assertions.json
require_owned_listener
"${clean_env[@]}" timeout --kill-after=5 90 "$node_path" "$here/cdp.mjs" "$port" seed "$qa_seed" "$scratch/home" > "$evidence/seed-private.log" 2>&1
require_owned_listener
"${clean_env[@]}" timeout --kill-after=5 120 "$node_path" "$here/v106-installed-acceptance.mjs" \
  --mode baseline --cdp-port "$port" --home "$scratch/home" --seed "$qa_seed" --receipt "$qa_receipt" > "$evidence/qa-private.log" 2>&1
[[ -s $qa_receipt ]]
require_owned_listener
phase=complete
status=passed
