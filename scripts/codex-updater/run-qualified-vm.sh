#!/usr/bin/env bash
# Run only the independently qualified harness on this exact PR merge checkout.
set -euo pipefail
umask 077
[[ $# == 1 && "${GITHUB_ACTIONS:-}" == true && "${GITHUB_EVENT_NAME:-}" == pull_request ]]
[[ "${GITHUB_SHA:-}" =~ ^[a-f0-9]{40}$ && "${RUNNER_TEMP:-}" == /* && -d "$RUNNER_TEMP" ]]
source_root=$(/usr/bin/realpath -e -- "${GITHUB_WORKSPACE:?}")
harness=$(/usr/bin/realpath -e -- "$1")
[[ "$(pwd -P)" == "$source_root" && "$harness" == "$source_root/.codex-updater-vm" ]]
[[ "$(/usr/bin/git -C "$source_root" rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "$(/usr/bin/git -C "$harness" rev-parse HEAD)" == ef2118219b69b25a1124021b77437c5620ba4149 ]]
[[ -z "$(/usr/bin/git -C "$harness" status --porcelain --untracked-files=all)" ]]
receipt=$(/usr/bin/mktemp "$RUNNER_TEMP/codex-vm-receipt.XXXXXXXX")
status=0
/usr/bin/env -i HOME="$RUNNER_TEMP" TMPDIR="$RUNNER_TEMP" PATH=/usr/bin:/bin LANG=C.UTF-8 \
  /usr/bin/bash "$harness/scripts/codex-updater/qa-vm-run.sh" "$source_root" "$GITHUB_SHA" \
  > "$receipt" 2>&1 || status=$?
/usr/bin/python3 -I "$source_root/scripts/codex-updater/vm-receipt.py" "$receipt" "$status" "$GITHUB_SHA"
if [[ "$status" != 0 ]]; then
  echo 'Offline VM qualification failed; see the sanitized receipt.' >&2
  exit "$status"
fi
