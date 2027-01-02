#!/usr/bin/env bash
# Invocation through v106-installed-acceptance.sh --candidate:
# <AppImage> <build-binding.json> <harness-commit> <new-evidence-dir> [direct-fuse|extract-and-run]
set -euo pipefail
umask 077
ulimit -c 0

if (( $# < 4 || $# > 5 )) || [[ ! ${3:-} =~ ^[a-f0-9]{40}$ ]]; then
  echo 'Expected AppImage, build binding JSON, exact harness commit, new evidence directory and optional launch mode.' >&2
  exit 2
fi
package=$(realpath -- "$1") binding=$(realpath -- "$2") harness_sha=$3 evidence=$4 mode=${5:-direct-fuse}
[[ ${package##*/} == Muskeg-Hub-x86_64.AppImage && -f $package && -f $binding ]]
[[ $mode == direct-fuse || $mode == extract-and-run ]]
[[ $(uname -s) == Linux && $(uname -m) == x86_64 && $EUID != 0 ]]

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(git -C "$here" rev-parse --show-toplevel)
runner=scripts/release/verify
node_path=$(realpath -- "$(command -v node)")
env -i "$node_path" -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
[[ $(git -C "$repo" rev-parse --verify "$harness_sha^{commit}") == "$harness_sha" ]]
for entry in v106-installed-acceptance.sh v106-installed-acceptance-candidate.sh; do
  git -C "$repo" show "$harness_sha:$runner/$entry" | cmp -s -- "$here/$entry" -
done
# No calls below this line may execute the input package outside the sandbox.
mkdir -- "$evidence"
evidence=$(realpath -- "$evidence")
scratch=$evidence/scratch
mkdir -- "$scratch" "$scratch"/{harness,input,etc,results}
phase=package-binding
cleanup=pass
containment=blocked
debugger=blocked

finish() {
  trap - EXIT
  set +e
  [[ ! -f $scratch/results/containment-ok ]] || containment=verified
  [[ ! -f $scratch/results/debugger-ok ]] || debugger=verified
  for log in "$scratch"/results/*-private.log; do
    [[ ! -f $log ]] || mv -- "$log" "$evidence/"
  done

  # A normal/timeout return from bwrap follows process-namespace teardown.
  # Independently refuse cleanup if the same namespace still has a visible member.
  local witness owned_namespace link
  for witness in "$scratch/results/pid-namespace" "$scratch/results/app-pid-namespace"; do
    [[ -f $witness ]] || continue
    read -r owned_namespace < "$witness"
    if [[ ! $owned_namespace =~ ^pid:\[[0-9]+\]$ ]]; then
      cleanup=failed
      break
    fi
    for link in /proc/[0-9]*/ns/pid; do
      if [[ $(readlink -- "$link" 2>/dev/null) == "$owned_namespace" ]]; then
        cleanup=failed
        break
      fi
    done
  done
  local assertions=$evidence/runner-assertions-private.json
  if [[ -f $scratch/results/assertions.json ]]; then mv -- "$scratch/results/assertions.json" "$assertions"; fi
  if [[ $cleanup == pass ]]; then
    timeout --kill-after=3 30 rm -rf --one-file-system -- "$scratch" || cleanup=failed
    [[ ! -e $scratch ]] || cleanup=failed
  fi

  local result_module=$evidence/receipt-module-private.mjs
  # This temporary helper always comes from the expected commit, even after body failures.
  git -C "$repo" show "$harness_sha:$runner/v106-installed-acceptance-runner.mjs" > "$result_module" &&
    env -i "$node_path" "$result_module" receipt "$evidence/binding-private.json" "$harness_sha" \
      "$mode" "$phase" "$cleanup" "$containment" "$debugger" "$assertions" > "$evidence/result.json"
  if [[ -s $evidence/result.json ]]; then cat "$evidence/result.json"; fi
  exit 1
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

git -C "$repo" archive "$harness_sha" "$runner" | tar -x -C "$scratch/harness"
module=$scratch/harness/$runner/v106-installed-acceptance-runner.mjs
install -m 0500 -- "$package" "$scratch/input/Muskeg-Hub-x86_64.AppImage"
env -i "$node_path" "$module" binding "$binding" "$scratch/input/Muskeg-Hub-x86_64.AppImage" \
  "$harness_sha" "$repo" > "$evidence/binding-private.json"

phase=host-prerequisites
for tool in bwrap ip ss Xvfb xauth python3 timeout; do
  command -v "$tool" >/dev/null
done
[[ $node_path == /usr/* ]] || install -m 0500 -- "$node_path" "$scratch/input/node"
inside_node=$node_path
[[ $node_path == /usr/* ]] || inside_node=/input/node

# Export no host HOME, GUI, D-Bus, resolver, device or proxy sockets. Xvfb starts
# inside the namespace. The only writable bind holds generated probe evidence.
printf 'lab:x:%s:%s:Acceptance:/tmp/home:/bin/bash\n' "$EUID" "$(id -g)" > "$scratch/etc/passwd"
printf 'lab:x:%s:\n' "$(id -g)" > "$scratch/etc/group"
printf 'passwd: files\ngroup: files\nhosts: files\n' > "$scratch/etc/nsswitch.conf"
printf '127.0.0.1 localhost\n::1 localhost\n' > "$scratch/etc/hosts"
printf 'nameserver 127.0.0.1\noptions attempts:1 timeout:1\n' > "$scratch/etc/resolv.conf"
mounts=()
for file in /etc/fonts /etc/ld.so.cache /etc/localtime; do
  [[ -e $file ]] || continue
  if [[ -d $file ]]; then mkdir -- "$scratch$file"; else touch -- "$scratch$file"; fi
  mounts+=(--ro-bind "$file" "$file")
done
if [[ $mode == direct-fuse ]]; then
  [[ -c /dev/fuse ]] && command -v fusermount3 >/dev/null
  mounts+=(--dev-bind /dev/fuse /dev/fuse)
fi

phase=sandbox-setup
# Close inherited descriptors, including any local connection passed by a caller.
namespace_args=()
for ns in net pid mnt ipc user; do namespace_args+=("$(readlink -- "/proc/self/ns/$ns")"); done
if env -i PATH=/usr/sbin:/usr/bin:/bin timeout --kill-after=10 360 python3 -I -c '
import os, resource, sys
os.closerange(3, resource.getrlimit(resource.RLIMIT_NOFILE)[0])
os.execvp(sys.argv[1], sys.argv[1:])
' \
  bwrap --unshare-user --unshare-pid --as-pid-1 --unshare-net --unshare-ipc --unshare-uts \
    --die-with-parent --new-session --clearenv --setenv PATH /usr/sbin:/usr/bin:/bin \
    --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/sbin /sbin \
    --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
    --proc /proc --dev /dev --tmpfs /tmp --tmpfs /run \
    --ro-bind "$scratch/etc" /etc "${mounts[@]}" \
    --ro-bind "$scratch/input" /input --ro-bind "$scratch/harness/$runner" /harness \
    --bind "$scratch/results" /results --chdir /tmp \
    /bin/bash /harness/v106-installed-acceptance-sandbox.sh "$inside_node" "$mode" "${namespace_args[@]}" \
    > "$evidence/sandbox-private.log" 2>&1 < /dev/null; then
  phase=non-send-probes-complete
elif [[ -f $scratch/results/phase ]]; then
  read -r phase < "$scratch/results/phase"
fi
