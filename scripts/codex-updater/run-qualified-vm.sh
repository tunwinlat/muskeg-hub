#!/usr/bin/env bash
# Run only the independently qualified harness on this exact PR merge checkout.
set -euo pipefail
umask 077
[[ $# == 1 && "${GITHUB_ACTIONS:-}" == true && "${GITHUB_EVENT_NAME:-}" == pull_request && "${GITHUB_REPOSITORY:-}" == tunwinlat/muskeg-hub ]]
[[ "${GITHUB_SHA:-}" =~ ^[a-f0-9]{40}$ && "${RUNNER_TEMP:-}" == /* && -d "$RUNNER_TEMP" ]]
/usr/bin/python3 -I -c 'import json,sys; event=json.load(open(sys.argv[1])); sys.exit(0 if type(event.get("number")) is int and event["number"] == 261 else 1)' "${GITHUB_EVENT_PATH:?}"
source_root=$(/usr/bin/realpath -e -- "${GITHUB_WORKSPACE:?}")
harness=$(/usr/bin/realpath -e -- "$1")
[[ "$(pwd -P)" == "$source_root" && "$harness" == "$source_root/.codex-updater-vm" ]]
[[ "$(/usr/bin/git -C "$source_root" rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ -z "$(/usr/bin/git -C "$source_root" status --porcelain --untracked-files=no)" ]]
[[ "$(/usr/bin/git -C "$harness" rev-parse HEAD)" == ef2118219b69b25a1124021b77437c5620ba4149 ]]
[[ -z "$(/usr/bin/git -C "$harness" status --porcelain --untracked-files=all)" ]]
lock_line=$(/usr/bin/sha256sum "$source_root/bun.lock")
[[ "${lock_line%% *}" == 359c13699c04740e6a28914db7f5cfe3aec1a030cecd714755d44aef5e4c824a ]]
reviewed_tree=$(/usr/bin/git -C "$source_root" merge-tree --write-tree \
  de51b7ecfdc61f673fc784bdb6b28279fc3366a2 aaf5e2f50a771487543f72a2d4d22d70d4f6bf4b 2>/dev/null)
[[ "$reviewed_tree" =~ ^[a-f0-9]{40}$ ]]
paths=$(/usr/bin/mktemp "$RUNNER_TEMP/codex-vm-paths.XXXXXXXX")
/usr/bin/git -C "$source_root" diff --no-renames --name-only -z "$reviewed_tree" "$GITHUB_SHA" -- > "$paths"
while IFS= read -r -d '' path; do
  case "$path" in
    .github/workflows/codex-updater.yml|.github/workflows/thin-client-proxy.yml|docs/codex-updater.md|\
    scripts/codex-updater/updater.test.mjs|scripts/codex-updater/verify.mjs|\
    scripts/codex-updater/run-qualified-vm.sh|scripts/codex-updater/vm-receipt-test.py|\
    scripts/codex-updater/vm-receipt.py|scripts/codex-updater/vm-selection.mjs) ;;
    *) echo 'Unreviewed source differences prevent VM qualification.' >&2; exit 1 ;;
  esac
done < "$paths"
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
