#!/usr/bin/env bash
set -euo pipefail
umask 077

receipt="${RUNNER_TEMP:?}/private-receipt"
mkdir -p "$receipt"
scratch=$(mktemp -d /private/tmp/cdx0180.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/home" "$scratch/tmp"
raw="$scratch/sandbox.log"
lifecycle="$scratch/lifecycle.txt"
touch "$raw" "$lifecycle"
sandbox_status=1
lifecycle_status=1

vendor="$RUNNER_TEMP/codex-vendor/installed-binary"
if [[ -s "$vendor" ]] && grep -qx vendor_payload=pass "$receipt/vendor.txt"; then
    binary=$(cat "$vendor")
    bun_path=$(command -v bun)
    clean=(env -i HOME="$scratch/home" TMPDIR="$scratch/tmp" PATH=/usr/bin:/bin:/usr/sbin:/sbin
        LANG=en_US.UTF-8 NO_COLOR=1 CRAFT_TEST_INSTALLED_CODEX=1 CRAFT_CODEX_BINARY="$binary")
    sandbox_status=0
    "${clean[@]}" "$bun_path" test packages/shared/src/agent/backend/codex/credential-sandbox.test.ts \
        > "$raw" 2>&1 || sandbox_status=$?
    lifecycle_status=0
    "${clean[@]}" CRAFT_CODEX_LIFECYCLE_RESULTS="$lifecycle" "$bun_path" \
        test packages/shared/src/agent/backend/codex/mac-codex-0180-lifecycle.test.ts \
        > "$scratch/lifecycle.log" 2>&1 || lifecycle_status=$?
fi

python3 -c '
import json
import pathlib
import re
import sys

sandbox, lifecycle, output = map(pathlib.Path, sys.argv[1:])
sandbox_cases = {
    "installed_prerequisites": "installed macOS Codex probe prerequisites",
    "explore_allowed_and_protected_reads": "safe (muskeg-explore): commands",
    "ask_allowed_and_protected_reads": "ask (muskeg-workspace): commands",
    "guarded_allowed_and_protected_reads": "guarded (muskeg-workspace): commands",
    "private_session_denial": "both sandboxed profiles block Private file reads and listings, including aliases",
    "staging_denial_and_plan_write": "both profiles deny staged upload writes and allow ordinary plans writes",
    "thread_profile_and_environment": "a thread started with Craft",
    "execute_legacy_control": "known residual, by design: Execute",
    "second_shell_command": "denies new backup and WhatsApp files on a second shell command",
}
cases = {name: "unavailable" for name in sandbox_cases}
for line in sandbox.read_text(errors="replace").splitlines():
    match = re.match(r"^\((pass|fail|skip)\) (.*)", line)
    if not match:
        continue
    status, text = match.groups()
    for name, label in sandbox_cases.items():
        if label in text:
            cases[name] = status if status != "skip" else "unavailable"
for name in (
    "app_server_initialize",
    "explore_start_and_local_turn",
    "ask_turn_transition",
    "resume_on_fresh_app_server",
    "explore_mode_after_resume",
):
    cases[name] = "unavailable"
    for status in ("pass", "fail"):
        if name + "=" + status in lifecycle.read_text().splitlines():
            cases[name] = status
policy = {
    "execute_legacy_control": "informational",
    "second_shell_command": "linux-only existing fixture",
}
output.write_text(json.dumps({"cases": cases, "coverage_notes": policy}, indent=2) + "\n")
for name, status in cases.items():
    print(name + "=" + status)
sys.exit(any(status != "pass" for name, status in cases.items() if name not in policy))
' "$raw" "$lifecycle" "$receipt/cases.json"
test "$sandbox_status" = 0 && test "$lifecycle_status" = 0
