#!/usr/bin/env bash
# Linux AppImage "stock host" launch check (#129), for a disposable ubuntu-24.04 runner.
#
# Usage: linux-stock-host.sh <Muskeg-Hub-x86_64.AppImage> <evidence-dir>
#
# A stock host has FUSE 3 (fusermount3, /dev/fuse) and NO libfuse2 (libfuse.so.2): Ubuntu 24.04+, Kali,
# Fedora, Arch, Debian 13. Before #90 the AppImage runtime dlopen()ed libfuse.so.2 and failed there with
# "dlopen(): error loading libfuse.so.2"; CI never saw it because every launch job installed libfuse2.
# This script launches the AppImage exactly like a user (directly, APPIMAGE_EXTRACT_AND_RUN unset) and
# passes only if the runtime mounted it through FUSE and the app is up.
#
# Needs: fuse3 (fusermount3), /dev/fuse, Xvfb (or an existing $DISPLAY), binutils-free tools only (grep, awk).
# Run scripts/release/verify/linux-stock-host-setup.sh first on a CI runner. Changes nothing on the host.
# Writes <evidence-dir>/summary.md (also appended to the job summary) and launch.log.
#
# Rows: 1 host (no libfuse.so.2, fusermount3, /dev/fuse), 2 runtime (no libfuse.so.2 reference in the
# first 256 KiB of the file, where the runtime lives), 3 launch (no dlopen error, a /tmp/.mount_* FUSE
# mount holding the app, still running after SETTLE seconds). Every row is evaluated, so a failure shows
# all of its symptoms. Exit status is 1 if any row failed.
#
# Environment: SETTLE (seconds the app must stay up, default 20), MOUNT_WAIT (seconds to wait for the
# mount, default 60).
set -uo pipefail

APPIMG=$(readlink -f "${1:?AppImage path}")
EV=${2:?evidence dir}
SETTLE=${SETTLE:-20}
MOUNT_WAIT=${MOUNT_WAIT:-60}
mkdir -p "$EV"
SUMMARY="$EV/summary.md"
LOG="$EV/launch.log"
FAILED=0
: > "$LOG"

{
  echo "### Linux AppImage on a stock host: $(. /etc/os-release && echo "$ID-$VERSION_ID") (${ImageVersion:-no image version}), kernel $(uname -r)"
  echo
  echo "AppImage: \`$(basename "$APPIMG")\`, sha256 \`$(sha256sum "$APPIMG" | cut -d' ' -f1)\`"
  echo
  echo "| Step | Result | Detail |"
  echo "|---|---|---|"
} > "$SUMMARY"
row() { printf '| %s | %s | %s |\n' "$1" "$2" "$(printf '%s' "$3" | tr '|\n' '/ ' | cut -c1-700)" >> "$SUMMARY"; echo "[$2] $1 - $3"; }
check() {  # check <name> <ok:0|1> <detail>
  if [ "$2" = 1 ]; then row "$1" PASS "$3"; else row "$1" FAIL "$3"; FAILED=1; fi
}

main_pids() { pgrep -x muskeg-hub | while read -r p; do tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q -- '--type=' || echo "$p"; done; }
stop_app() {
  local p end
  for p in $(main_pids); do kill -TERM "$p" 2>/dev/null; done
  end=$((SECONDS + 20))
  while [ $SECONDS -lt $end ] && [ -n "$(pgrep -x muskeg-hub)" ]; do sleep 1; done
  pkill -KILL -x muskeg-hub 2>/dev/null
  pkill -KILL -f "^$APPIMG" 2>/dev/null   # anchored on the path, so it can't match this script
  sleep 1
}
finish() {
  stop_app
  [ -n "${XVFB_PID:-}" ] && kill "$XVFB_PID" 2>/dev/null
  cat "$SUMMARY" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
  exit "$FAILED"
}

# ---- 1. host: FUSE 3 yes, libfuse2 no
fuse2=$(ldconfig -p 2>/dev/null | grep -F 'libfuse.so.2' | head -1)
check "1 host has no libfuse.so.2" "$([ -z "$fuse2" ] && echo 1 || echo 0)" "${fuse2:-not resolvable via ldconfig}"
check "1 host has fusermount3 and /dev/fuse" "$(command -v fusermount3 >/dev/null && [ -c /dev/fuse ] && echo 1 || echo 0)" "fusermount3=$(command -v fusermount3 || echo none) $(ls -l /dev/fuse 2>&1)"

# ---- 2. the runtime at the start of the file must not name libfuse.so.2 (legacy runtimes dlopen it)
refs=$(head -c 262144 "$APPIMG" | grep -a -c 'libfuse\.so\.2')
check "2 runtime has no libfuse.so.2 reference" "$([ "$refs" = 0 ] && echo 1 || echo 0)" "$refs matching line(s) in the first 256 KiB (a legacy type-2 runtime has them)"

# ---- 3. launch it like a user: directly, no extract-and-run
if ! pgrep -x Xvfb >/dev/null && [ -z "${DISPLAY:-}" ]; then
  export DISPLAY=:99
  Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
  XVFB_PID=$!
  sleep 2
fi
export DISPLAY=${DISPLAY:-:99}
home=$(mktemp -d)
trap 'rm -rf "$home"' EXIT
stop_app
rm -f "$EV/launch.exit"   # a stale file from an earlier run would end the wait below at once
# ELECTRON_DISABLE_SANDBOX only keeps the "security sandbox" dialog out of the way on Ubuntu 24.04; the
# sandbox itself is checked by linux-sandbox.sh. MUSKEG_DISABLE_UPDATES: no network.
( env -u APPIMAGE_EXTRACT_AND_RUN HOME="$home" XDG_CONFIG_HOME="$home/.config" MUSKEG_DISABLE_UPDATES=1 \
    ELECTRON_DISABLE_SANDBOX=1 CRAFT_IS_PACKAGED=false setsid "$APPIMG" >> "$LOG" 2>&1 < /dev/null; echo "$?" > "$EV/launch.exit" ) &

pid=""; end=$((SECONDS + MOUNT_WAIT))
while [ $SECONDS -lt $end ]; do
  pid=$(main_pids | head -1)
  [ -n "$pid" ] && break
  # The runtime exits at once when it can't load FUSE: no point waiting out the clock.
  [ -f "$EV/launch.exit" ] && break
  sleep 1
done

dl=$(grep -m1 -E 'dlopen\(\)|error loading libfuse|AppImages require FUSE' "$LOG" | cut -c1-200)
check "3 no libfuse dlopen error" "$([ -z "$dl" ] && echo 1 || echo 0)" "${dl:-log has no libfuse error}"

mnt=""; fstype=""
if [ -n "$pid" ]; then
  mnt=$(dirname "$(readlink "/proc/$pid/exe" 2>/dev/null)")
  fstype=$(awk -v m="$mnt" '$2==m {print $3}' /proc/mounts | head -1)
fi
check "3 /tmp/.mount_* FUSE mount holds the app" "$([[ "$mnt" == /tmp/.mount_* && "$fstype" == fuse* ]] && echo 1 || echo 0)" \
  "pid=${pid:-none} exe dir=${mnt:-none} fstype=${fstype:-none}; mounts: $(grep -c ' /tmp/\.mount_' /proc/mounts || true)"

sleep "$SETTLE"
alive=no; [ -n "$(main_pids)" ] && alive=yes
code=""; [ -f "$EV/launch.exit" ] && [ "$alive" = no ] && code=" exit=$(cat "$EV/launch.exit")"
check "3 still running after ${SETTLE}s" "$([ "$alive" = yes ] && echo 1 || echo 0)" "alive=$alive$code; first log line: $(head -c 300 "$LOG" | head -1)"
finish
