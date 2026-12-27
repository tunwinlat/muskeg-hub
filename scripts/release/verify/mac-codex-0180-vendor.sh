#!/usr/bin/env bash
set -euo pipefail

: "${ARCH:?}" "${MACHINE:?}" "${RUNNER_TEMP:?}"
test "${CODEX_VERSION:?}" = 0.180.0
case "$ARCH" in
    arm64)
        target=aarch64-apple-darwin
        archive_sha=d7d206f1f3469b034fa9d90ff44bac7c324a08fd627b1afe5aaa6050c4810f97d2b2d2b6e69e06fa0e30e371b5325bb6f3a3c8fa71440d6c80d5b8d5493c4024
        ;;
    x64)
        target=x86_64-apple-darwin
        archive_sha=01cb5ac96899d6c395402664644305cd1079784622f016a27ac6aff902d94a4c231fc6533cc45554cffd991907457bf42d876c8d8ac4afca242923cd8aa98708
        ;;
    *) exit 2 ;;
esac

# Both registry signatures and SLSA attestations were verified with npm audit signatures.
# The attestations tie these exact archive digests to openai/codex, rust-v0.180.0,
# .github/workflows/rust-release.yml at cc8ab2ea5654c15673ca3095fee461c88429a0c3.
scratch="$RUNNER_TEMP/codex-vendor"
receipt="$RUNNER_TEMP/private-receipt/vendor.txt"
vendor="vendor/$target"
package="@openai/codex-darwin-$ARCH"
binaries=(bin/codex bin/codex-code-mode-host codex-resources/voice/bin/codex-voice-host)

normalize() {
    cp "$1" "$2"
    if codesign -d "$2" >/dev/null 2>&1; then
        codesign --remove-signature "$2"
    fi
}

check_payload() {
    local expected=$1 actual=$2
    test -x "$actual"
    test "$(lipo -archs "$actual")" = "$MACHINE"
    if ! cmp -s "$expected" "$actual"; then
        normalize "$expected" "$scratch/reference.macho"
        normalize "$actual" "$scratch/actual.macho"
        cmp -s "$scratch/reference.macho" "$scratch/actual.macho"
    fi
}

case "${1:?Expected fetch or installed}" in
    fetch)
        mkdir -m 700 "$scratch"
        tarball="$scratch/codex.tgz"
        curl --silent --show-error --fail --proto '=https' --max-time 120 \
            "https://registry.npmjs.org/@openai/codex/-/codex-$CODEX_VERSION-darwin-$ARCH.tgz" \
            -o "$tarball"
        test "$(shasum -a 512 "$tarball" | cut -d' ' -f1)" = "$archive_sha"
        {
            printf 'registry_archive_sha512=%s\n' "$archive_sha"
            printf 'provenance_repo=openai/codex\nprovenance_tag=rust-v0.180.0\n'
            printf 'provenance_commit=cc8ab2ea5654c15673ca3095fee461c88429a0c3\n'
        } > "$receipt"
        for path in "${binaries[@]}"; do
            mkdir -p "$scratch/$(dirname "$path")"
            tar -xOf "$tarball" "package/$vendor/$path" > "$scratch/$path"
            cmp -s "$scratch/$path" "node_modules/$package/$vendor/$path"
            printf 'registry %s %s\n' "$(shasum -a 256 "$scratch/$path" | cut -d' ' -f1)" "$path" >> "$receipt"
        done
        ;;
    installed)
        shift
        test "$#" = 3
        for kind in unpacked dmg zip; do
            payload="$1/Contents/Resources/app/node_modules/$package/$vendor"
            shift
            # The app-server cases run bin/codex. Require a registry-content match for that
            # executable. The package verifier checks all bundled Mach-O architectures and
            # the app signature covers the other tools. Retain their packaged hashes.
            echo "Verifying $kind app-server executable against the authenticated archive"
            check_payload "$scratch/bin/codex" "$payload/bin/codex"
            for path in "${binaries[@]}"; do
                test -x "$payload/$path"
                test "$(lipo -archs "$payload/$path")" = "$MACHINE"
                printf '%s %s %s\n' "$kind" "$(shasum -a 256 "$payload/$path" | cut -d' ' -f1)" "$path" >> "$receipt"
            done
            if [[ "$kind" = dmg ]]; then
                test "$(env -i PATH=/usr/bin:/bin "$payload/bin/codex" --version)" = 'codex-cli 0.180.0'
                printf '%s\n' "$payload/bin/codex" > "$scratch/installed-binary"
            fi
        done
        printf 'vendor_payload=pass\n' >> "$receipt"
        ;;
    *) exit 2 ;;
esac
