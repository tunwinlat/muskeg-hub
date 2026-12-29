#!/usr/bin/env bash
set -euo pipefail
umask 077

pin="${1:?Specify the Codex pin}"
case "$pin" in 0.177.1|0.180.0) ;; *) exit 2 ;; esac
harness="$PWD/scripts/release/qa-261"
base=aa09b3f29ce3051abc9cbcd751a5d0d9bb0f32ae
receipt="${RUNNER_TEMP:?}/qa-261-receipts/$pin"
mkdir -p "$receipt"
scratch=$(mktemp -d "$RUNNER_TEMP/qa-261-$pin.XXXXXXXX")
status="$receipt/stages.txt"
phase=host
pid=
mounted=false
cleanup() {
    local result=$?
    trap - EXIT
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
    if "$mounted"; then hdiutil detach "$scratch/mount" >/dev/null || true; fi
    if [[ "$result" != 0 ]]; then
        printf '%s=fail\n' "$phase" >> "$status"
        echo "::error::Codex $pin ($ARCH) failed at $phase"
    fi
    # Runner artifacts contain only the receipt. Raw fixture output stays on the runner.
    if ! mount | grep -Fq " on $scratch/mount ("; then
        rm -rf -- "$scratch"
    fi
    exit "$result"
}
trap cleanup EXIT
pass() { printf '%s=pass\n' "$phase" >> "$status"; }

test "$(uname -s)" = Darwin
test "$(uname -m)" = "$MACHINE"
test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
test "$(bun --version)" = 1.3.10
{
    printf 'source=%s\nharness=%s\ncodex=%s\nrunner_label=%s\nrunner_arch=%s\n' \
        "$base" "$GITHUB_SHA" "$pin" "$RUNNER_LABEL" "$MACHINE"
    printf 'image_os=%s\nimage_version=%s\n' "${ImageOS:-unknown}" "${ImageVersion:-unknown}"
    sw_vers
    bun --version
    node --version
} > "$receipt/host.txt"
touch "$scratch/tests.log"
python3 "$harness/cases.py" "$scratch/tests.log" "$receipt/cases.json" || true
pass

phase=locked_build_inputs
mkdir "$scratch/source" "$scratch/home" "$scratch/temp" "$scratch/registry"
git archive "$base" | tar -xf - -C "$scratch/source"
cd "$scratch/source"
if [[ "$pin" = 0.177.1 ]]; then git apply --unidiff-zero "$harness/codex-0177.patch"; fi
test "$(node -p 'require("./packages/shared/package.json").dependencies["@openai/codex"]')" = "$pin"
shasum -a 256 bun.lock packages/shared/package.json > "$receipt/inputs.sha256"

# Use the source revision's staging steps, excluding its secrets and signing sections.
original=apps/electron/scripts/build-dmg.sh
test "$(git hash-object "$original")" = 9cfe453ea514eb67fd1a405148ebd07ef04e67af
stager=apps/electron/scripts/qa-261-stage.sh
awk '
    /^# Sync secrets/ { omit = 1 }
    /^# Parse arguments/ { omit = 0 }
    /^# 7\. Package with electron-builder/ { exit }
    !omit { print }
' "$original" > "$stager"
pass

phase=prepare
HOME="$scratch/home" TMPDIR="$scratch/temp" bash "$stager" "$ARCH"
pass

phase=registry_identity
test "$(node -p 'require("./node_modules/@openai/codex/package.json").version')" = "$pin"
package="@openai/codex-darwin-$ARCH"
expected=$(awk -F'"' -v key="$package" -v pin="@openai/codex@$pin-darwin-$ARCH" '
    $2 == key && $4 == pin { print $(NF - 1) }
' bun.lock)
test -n "$expected"
archive="$scratch/registry/codex.tgz"
curl --silent --show-error --fail --proto '=https' --max-time 120 \
    "https://registry.npmjs.org/@openai/codex/-/codex-$pin-darwin-$ARCH.tgz" -o "$archive"
actual="sha512-$(openssl dgst -sha512 -binary "$archive" | openssl base64 -A)"
test "$actual" = "$expected"
tar -xzf "$archive" -C "$scratch/registry"
registry="$scratch/registry/package"
test "$(node -p 'require(process.argv[1]).name' "$registry/package.json")" = '@openai/codex'
test "$(node -p 'require(process.argv[1]).version' "$registry/package.json")" = "$pin-darwin-$ARCH"
diff -qr "$registry" "node_modules/$package"
printf 'registry_archive_integrity=%s\nplatform_package=%s\n' "$actual" "$package@$pin-darwin-$ARCH" \
    > "$receipt/vendor.txt"
pass

phase=unsigned_package
config=apps/electron/qa-261-builder.yml
python3 - "$config" "$package" <<'PY'
from pathlib import Path
import sys

destination, package = sys.argv[1:]
source = Path("apps/electron/electron-builder.yml").read_text()
head, mac = source.split("\nmac:\n", 1)
assert mac.count("  hardenedRuntime: true\n") == 1
mac = mac.replace("  hardenedRuntime: true\n", "  hardenedRuntime: false\n", 1)
mac = (
    "  identity: null\n"
    "  notarize: false\n"
    + mac.replace("  extraResources:\n", (
        "  extraResources:\n"
        f"    - from: ../../node_modules/{package}\n"
        f"      to: app/node_modules/{package}\n"
    ), 1)
)
Path(destination).write_text(head + "\nmac:\n" + mac)
PY
shasum -a 256 "$config" >> "$receipt/inputs.sha256"
(
    cd apps/electron
    env -u CSC_LINK -u CSC_KEY_PASSWORD -u CSC_NAME -u APPLE_SIGNING_IDENTITY \
        CSC_IDENTITY_AUTO_DISCOVERY=false HOME="$scratch/home" TMPDIR="$scratch/temp" \
        ../../node_modules/.bin/electron-builder --config qa-261-builder.yml \
        --mac dmg "--$ARCH" --publish never -c.dmg.sign=false -c.dmg.writeUpdateInfo=false
)
dmg="$PWD/apps/electron/release/Muskeg-Hub-$ARCH.dmg"
shasum -a 256 "$dmg" | awk '{ print $1 "  Muskeg-Hub.dmg" }' > "$receipt/package.sha256"
pass

phase=installed_integrity
mkdir "$scratch/mount" "$scratch/install"
hdiutil verify "$dmg"
hdiutil attach -readonly -nobrowse -mountpoint "$scratch/mount" "$dmg"
mounted=true
app="$scratch/install/Muskeg Hub.app"
ditto "$scratch/mount/Muskeg Hub.app" "$app"
hdiutil detach "$scratch/mount"
mounted=false
executable="$app/Contents/MacOS/Muskeg Hub"
test "$(lipo -archs "$executable")" = "$MACHINE"
test "$(shasum -a 256 "$dmg" | cut -d' ' -f1)" = "$(cut -d' ' -f1 "$receipt/package.sha256")"
bun run scripts/check-bundle-telemetry.ts "$app/Contents/Resources/app/dist"
installed="$app/Contents/Resources/app/node_modules/$package"
diff -qr "$registry" "$installed"
target=x86_64-apple-darwin
if [[ "$ARCH" = arm64 ]]; then target=aarch64-apple-darwin; fi
relative="vendor/$target/bin/codex"
binary="$installed/$relative"
test "$(lipo -archs "$binary")" = "$MACHINE"
{
    printf 'app_executable_sha256=%s\n' "$(shasum -a 256 "$executable" | cut -d' ' -f1)"
    for kind in registry installed; do
        root="$registry"
        if [[ "$kind" = installed ]]; then root="$installed"; fi
        printf '%s_codex_sha256=%s\n' "$kind" "$(shasum -a 256 "$root/$relative" | cut -d' ' -f1)"
        (cd "$root" && find "vendor/$target" -type f -perm -100 -print | LC_ALL=C sort | while IFS= read -r path; do
            printf '%s ' "$kind"
            shasum -a 256 "$path"
        done)
    done
} >> "$receipt/vendor.txt"
pass

phase=installed_codex_version
clean=(env -i HOME="$scratch/home" TMPDIR="$scratch/temp" PATH=/usr/bin:/bin:/usr/sbin:/sbin)
version=$("${clean[@]}" "$binary" --version)
shasum -a 256 apps/electron/vendor/bun/bun >> "$receipt/inputs.sha256"
test "$version" = "codex-cli $pin"
printf 'installed_version=%s\n' "$version" >> "$receipt/vendor.txt"
pass

phase=unsigned_app_readiness
port=9223
if lsof -nP -iTCP:"$port" -sTCP:LISTEN | grep -q .; then exit 1; fi
"${clean[@]}" CRAFT_CONFIG_DIR="$scratch/config" "$executable" \
    "--user-data-dir=$scratch/profile" "--remote-debugging-port=$port" > "$scratch/app.log" 2>&1 &
pid=$!
if ! node "$harness/ready.mjs" "$port" ready > "$scratch/cdp.log" 2>&1; then
    if kill -0 "$pid" 2>/dev/null; then
        echo 'app_process=running_without_renderer' >> "$status"
    else
        app_exit=0
        wait "$pid" || app_exit=$?
        pid=
        printf 'app_exit=%s\n' "$app_exit" >> "$status"
    fi
    exit 1
fi
pass

phase=installed_signed_out_account
node "$harness/ready.mjs" "$port" account > "$scratch/account.log" 2>&1
pass

phase=direct_bundled_sandbox_probe
git apply --unidiff-zero "$harness/installed-fixture.patch"
bun_path=$(command -v bun)
probe_exit=0
"${clean[@]}" NO_COLOR=1 CRAFT_TEST_INSTALLED_CODEX=1 CRAFT_CODEX_BINARY="$binary" \
    "$bun_path" test --test-name-pattern qa261_ \
    packages/shared/src/agent/backend/codex/credential-sandbox.test.ts > "$scratch/tests.log" 2>&1 || probe_exit=$?
printf 'probe_exit=%s\n' "$probe_exit" >> "$status"
python3 "$harness/cases.py" "$scratch/tests.log" "$receipt/cases.json"
test "$probe_exit" = 0
pass
