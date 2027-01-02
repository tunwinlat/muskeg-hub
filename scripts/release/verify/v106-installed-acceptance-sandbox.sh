#!/usr/bin/env bash
# Internal Linux candidate namespace entry.
set -euo pipefail
umask 077
node=$1 mode=$2
shift 2
printf '%s\n' containment-check > /results/phase
[[ $$ == 1 ]]
for ns in net pid mnt ipc user; do
  current=$(readlink -- "/proc/self/ns/$ns")
  [[ $current == "$ns:"* && $current != "$1" ]]
  [[ $ns != pid ]] || printf '%s\n' "$current" > /results/pid-namespace
  shift
done
[[ $# == 0 ]]
links=$(ip -o link show)
[[ $links =~ ^[0-9]+:\ lo:\  && $links != *$'\n'* ]]
for family in 4 6; do
  # Check all policy-routing tables, not just the main table.
  routes=$(ip -"$family" -o route show table all)
  [[ -n $routes ]]
  while read -r route; do
    [[ " $route " == *" dev lo "* ]]
  done <<< "$routes"
done
nnp=0
capability_sets=0
while read -r key value _; do
  case $key in
    NoNewPrivs:) [[ $value == 1 ]]; nnp=1 ;;
    CapInh:|CapPrm:|CapEff:|CapBnd:|CapAmb:)
      [[ $value == 0000000000000000 ]]
      capability_sets=$((capability_sets + 1)) ;;
  esac
done < /proc/self/status
[[ $nnp == 1 && $capability_sets == 5 ]]
"$node" /harness/v106-installed-acceptance-runner.mjs network

mkdir -m 700 /tmp/{home,config,cache,state,data,runtime,profile,app-tmp,work}
export HOME=/tmp/home XDG_CONFIG_HOME=/tmp/config XDG_CACHE_HOME=/tmp/cache XDG_STATE_HOME=/tmp/state
export XDG_DATA_HOME=/tmp/data XDG_RUNTIME_DIR=/tmp/runtime CRAFT_CONFIG_DIR="$HOME/.craft-agent"
export MUSKEG_DISABLE_UPDATES=1 ELECTRON_DISABLE_SANDBOX=1 TMPDIR=/tmp/app-tmp LANG=C.UTF-8
export FUSERMOUNT_PROG=/usr/bin/fusermount3
mkdir -m 700 -- "$CRAFT_CONFIG_DIR"
# Preselect the existing "Setup later" preference for the disposable profile.
# Keep onboarding's implicit workspace transition outside the CDP probe.
printf '%s\n' '{"workspaces":[],"activeWorkspaceId":null,"activeSessionId":null,"setupDeferred":true}' > "$CRAFT_CONFIG_DIR/config.json"
printf '%s\n' private-display > /results/phase
export DISPLAY=:99 XAUTHORITY=/tmp/Xauthority
touch "$XAUTHORITY"
"$node" -e 'console.log("add :99 MIT-MAGIC-COOKIE-1", require("node:crypto").randomBytes(16).toString("hex"))' |
  xauth -q -f "$XAUTHORITY" source -
[[ -s $XAUTHORITY ]]
Xvfb "$DISPLAY" -screen 0 1280x900x24 -nolisten tcp -auth "$XAUTHORITY" \
  > /results/xvfb-private.log 2>&1 < /dev/null &
display_pid=$!
for (( attempt=0; attempt<40; attempt++ )); do
  kill -0 "$display_pid" 2>/dev/null
  [[ ! -S /tmp/.X11-unix/X99 ]] || break
  sleep 0.25
done
[[ -S /tmp/.X11-unix/X99 ]]

appimage=/input/Muskeg-Hub-x86_64.AppImage
port=9337
app_dir=
launcher=$appimage
cd /tmp/work
printf '%s\n' package-launch > /results/phase

# The package and its children cannot open runner files or /proc entries from
# the runner's PID namespace. Both share only the fresh loopback network and
# explicit synthetic directories. The only inherited writable FDs are logs.
boundary=()
for ns in net pid mnt ipc user; do boundary+=("$(readlink -- "/proc/self/ns/$ns")"); done
outer_net=${boundary[0]}
inner_mounts=()
if [[ $mode == direct-fuse ]]; then inner_mounts+=(--dev-bind /dev/fuse /dev/fuse); fi
inner=(
  bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts --disable-userns --die-with-parent
  --new-session --clearenv --setenv PATH /usr/sbin:/usr/bin:/bin
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin
  --symlink usr/lib /lib --symlink usr/lib64 /lib64
  --proc /proc --dev /dev "${inner_mounts[@]}" --tmpfs /run --ro-bind /etc /etc
  --ro-bind /input /input --ro-bind /harness /harness --bind /tmp /tmp
  --chdir /tmp/work
)
for key in HOME XDG_CONFIG_HOME XDG_CACHE_HOME XDG_STATE_HOME XDG_DATA_HOME XDG_RUNTIME_DIR CRAFT_CONFIG_DIR \
    MUSKEG_DISABLE_UPDATES ELECTRON_DISABLE_SANDBOX TMPDIR LANG FUSERMOUNT_PROG DISPLAY XAUTHORITY; do
  inner+=(--setenv "$key" "${!key}")
done
# Validate the child boundary before giving any subprocess access to the package.
"${inner[@]}" /bin/bash /harness/v106-installed-acceptance-app.sh "${boundary[@]}" "$node" /harness/v106-installed-acceptance-runner.mjs network
touch /results/containment-ok
if [[ $mode == extract-and-run ]]; then
  "${inner[@]}" /bin/bash /harness/v106-installed-acceptance-app.sh "${boundary[@]}" \
    "$appimage" --appimage-extract > /results/extract-private.log 2>&1
  app_dir=$PWD/squashfs-root
  launcher=$app_dir/AppRun
  inner+=(--ro-bind "$app_dir" "$app_dir" --setenv APPIMAGE "$appimage" --setenv APPDIR "$app_dir")
fi

[[ -z $(ss -H -ltn "sport = :$port") ]]
"${inner[@]}" /bin/bash /harness/v106-installed-acceptance-app.sh "${boundary[@]}" \
  "$launcher" --remote-debugging-address=127.0.0.1 "--remote-debugging-port=$port" \
  --user-data-dir=/tmp/profile > /results/app-private.log 2>&1 < /dev/null &
sandbox_pid=$!
for (( attempt=0; attempt<120; attempt++ )); do
  kill -0 "$sandbox_pid" 2>/dev/null
  listeners=$(ss -H -ltnp "sport = :$port")
  [[ -z $listeners ]] || break
  sleep 0.5
done
printf '%s\n' debugger-witness > /results/phase
[[ -n $listeners && $listeners != *$'\n'* ]]
read -r _ _ _ address _ owner <<< "$listeners"
[[ $address == "127.0.0.1:$port" && $owner =~ pid=([0-9]+), ]]
listener_pid=${BASH_REMATCH[1]}
[[ $(readlink -- "/proc/$listener_pid/ns/net") == "$outer_net" ]]
app_namespace=$(readlink -- "/proc/$listener_pid/ns/pid")
[[ $app_namespace != "${boundary[1]}" ]]
printf '%s\n' "$app_namespace" > /results/app-pid-namespace
exe=$(readlink -- "/proc/$listener_pid/exe")
pgid=$(ps -o pgid= -p "$listener_pid")
app_pid=${pgid//[[:space:]]/}
[[ $app_pid =~ ^[1-9][0-9]*$ ]]
if [[ $mode == direct-fuse ]]; then
  app_dir=$(dirname -- "$exe")
  [[ $app_dir == /tmp/app-tmp/.mount_* || $app_dir == /tmp/.mount_* ]]
  [[ $(findmnt -n -T "$exe" -o FSTYPE) == fuse* ]]
  tr '\0' '\n' < "/proc/$listener_pid/environ" | grep -Fx "APPIMAGE=$appimage" >/dev/null
fi
[[ $exe == "$app_dir/muskeg-hub" && -f $app_dir/resources/app/dist/renderer/index.html ]]
"$node" /harness/v106-installed-acceptance-runner.mjs probe "$port" "$app_pid" "$exe" \
  "$app_dir/resources/app/dist/renderer/index.html" > /results/probe-private.log 2>&1
