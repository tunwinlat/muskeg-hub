#!/usr/bin/env bash
set -euo pipefail
umask 077

pin="${1:?Specify the Codex pin}"
case "$pin" in 0.177.1|0.180.0) ;; *) exit 2 ;; esac
harness="$PWD/scripts/release/qa-261"
base=aaf5e2f50a771487543f72a2d4d22d70d4f6bf4b
fixture=packages/shared/src/agent/backend/codex/credential-sandbox.test.ts
fixture_blob=f41c0455a0626307c5fb6580f8812b2ea55b0752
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
python3 "$harness/final-cases.py" "$scratch/tests.log" "$receipt/cases.json" || true
pass

phase=locked_build_inputs
mkdir "$scratch/source" "$scratch/home" "$scratch/temp" "$scratch/registry"
if ! git cat-file -e "$base^{commit}" 2>/dev/null; then
    git fetch --no-tags https://github.com/tunwinlat/muskeg-hub.git "$base"
fi
test "$(git rev-parse "$base:$fixture")" = "$fixture_blob"
git archive "$base" | tar -xf - -C "$scratch/source"
cd "$scratch/source"
test "$(git hash-object "$fixture")" = "$fixture_blob"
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

phase=ripgrep_input
target=x86_64-apple-darwin
ripgrep_sha=591c693e80bb444ef1907b2a906feb9c77bcafe1cdf509107cc75dcf0e875bd2
if [[ "$ARCH" = arm64 ]]; then
    target=aarch64-apple-darwin
    ripgrep_sha=2fa16464fd8638588a67c7fc172d3c4b57fbdc65dff366e10b0b0e90734628a6
fi
# Seed the locked @vscode/ripgrep postinstall cache with a verified official release asset.
asset="ripgrep-v15.0.1-$target.tar.gz"
job_cache="$RUNNER_TEMP/qa-261-ripgrep"
mkdir -p "$job_cache" "$scratch/temp/vscode-ripgrep-cache-1.17.1"
if [[ ! -f "$job_cache/$asset" ]]; then
    curl --silent --show-error --fail --location --proto '=https' --max-time 120 \
        "https://github.com/microsoft/ripgrep-prebuilt/releases/download/v15.0.1/$asset" \
        -o "$scratch/$asset"
    test "$(shasum -a 256 "$scratch/$asset" | cut -d' ' -f1)" = "$ripgrep_sha"
    mv "$scratch/$asset" "$job_cache/$asset"
fi
test "$(shasum -a 256 "$job_cache/$asset" | cut -d' ' -f1)" = "$ripgrep_sha"
cp "$job_cache/$asset" "$scratch/temp/vscode-ripgrep-cache-1.17.1/$asset"
printf '%s  %s\n' "$ripgrep_sha" "$asset" >> "$receipt/inputs.sha256"
pass

phase=prepare
HOME="$scratch/home" TMPDIR="$scratch/temp" bash "$stager" "$ARCH"
test "$(lipo -archs node_modules/@vscode/ripgrep/bin/rg)" = "$MACHINE"
shasum -a 256 node_modules/@vscode/ripgrep/bin/rg >> "$receipt/inputs.sha256"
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
app_ready=false
account_ready=false
if lsof -nP -iTCP:"$port" -sTCP:LISTEN | grep -q .; then
    echo 'cdp_port=occupied' >> "$status"
else
    "${clean[@]}" CRAFT_CONFIG_DIR="$scratch/config" "$executable" \
        "--user-data-dir=$scratch/profile" "--remote-debugging-port=$port" > "$scratch/app.log" 2>&1 &
    pid=$!
    if node "$harness/ready.mjs" "$port" ready > "$scratch/cdp.log" 2>&1; then
        app_ready=true
    fi
fi
if "$app_ready"; then
    pass
    if node "$harness/ready.mjs" "$port" account > "$scratch/account.log" 2>&1; then
        account_ready=true
        echo 'installed_signed_out_account=pass' >> "$status"
    else
        echo 'installed_signed_out_account=fail' >> "$status"
    fi
else
    echo 'unsigned_app_readiness=fail' >> "$status"
    echo 'installed_signed_out_account=unavailable' >> "$status"
fi
if [[ -n "$pid" ]]; then
    if kill -0 "$pid" 2>/dev/null; then
        if ! "$app_ready"; then
            echo 'app_process=running_without_ready_renderer' >> "$status"
        fi
        kill "$pid" 2>/dev/null || true
        wait "$pid" || true
    else
        app_exit=0
        wait "$pid" || app_exit=$?
        printf 'app_exit=%s\n' "$app_exit" >> "$status"
    fi
    pid=
fi

phase=direct_bundled_sandbox_probe
test "$(git hash-object "$fixture")" = "$fixture_blob"
git apply --unidiff-zero "$harness/final-installed-adapter.patch"
{
    printf 'original_blob=%s\nadapted_blob=%s\n' "$fixture_blob" "$(git hash-object "$fixture")"
    shasum -a 256 "$harness/final-installed-adapter.patch" | awk '{ print $1 "  final-installed-adapter.patch" }'
} > "$receipt/fixture.txt"
bun_path=$(command -v bun)
probe_exit=0
"${clean[@]}" NO_COLOR=1 CRAFT_TEST_INSTALLED_CODEX=1 CRAFT_CODEX_BINARY="$binary" \
    "$bun_path" test --test-name-pattern \
    'installed macOS fixture prerequisites|alias listing classification accepts only exact metadata|both sandboxed profiles block Private file reads and listings, including aliases' \
    "$fixture" > "$scratch/tests.log" 2>&1 || probe_exit=$?
printf 'probe_exit=%s\n' "$probe_exit" >> "$status"
git apply -R --unidiff-zero "$harness/final-installed-adapter.patch"
test "$(git hash-object "$fixture")" = "$fixture_blob"
printf 'restored_blob=%s\n' "$fixture_blob" >> "$receipt/fixture.txt"
python3 "$harness/final-cases.py" "$scratch/tests.log" "$receipt/cases.json"
test "$probe_exit" = 0
pass

phase=complete_qualification
test "$app_ready:$account_ready" = true:true
pass
