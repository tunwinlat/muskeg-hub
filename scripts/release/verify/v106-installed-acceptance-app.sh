#!/usr/bin/env bash
# Inner package launcher. Untrusted package artifacts only run after this gate.
set -euo pipefail
[[ $(readlink -- /proc/self/ns/net) == "$1" && ! -e /results ]]
shift
for ns in pid mnt ipc user; do
  current=$(readlink -- "/proc/self/ns/$ns")
  [[ $current == "$ns:"* && $current != "$1" ]]
  shift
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
if unshare --user --map-root-user /bin/true 2>/dev/null; then exit 1; fi
exec setsid -- "$@"
