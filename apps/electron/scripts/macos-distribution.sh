#!/bin/bash
# Invoke after credential-free build-dmg.sh <arch> --prepare-only.
set +x
set -euo pipefail

fail() {
    echo "macOS distribution: $*" >&2
    exit 1
}

action=${1:-}
arch=${2:-}
case "$arch" in
    arm64) machine=arm64 ;;
    x64) machine=x86_64 ;;
    *) fail "expected arm64 or x64" ;;
esac
case "$action" in
    sign) [[ $# == 2 ]] || fail "usage: sign <arch>" ;;
    verify) [[ $# == 3 ]] || fail "usage: verify <arch> <release-dir>" ;;
    *) fail "expected sign or verify" ;;
esac
expected_version=${MACOS_EXPECTED_VERSION:-}
[[ "$expected_version" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]] || fail "expected a stable X.Y.Z MACOS_EXPECTED_VERSION"
[[ ${MACOS_SIGNING_TEAM_ID:-} =~ ^[A-Z0-9]{10}$ ]] || fail "expected a valid MACOS_SIGNING_TEAM_ID"
if [[ "$action" == sign ]]; then
    for name in CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY_BASE64 APPLE_API_KEY_ID APPLE_API_ISSUER; do
        [[ -n ${!name:-} ]] || fail "missing $name"
    done
    [[ ${MACOS_SIGNING_ENABLED:-} == true ]] || fail "protected signing is disabled"
    # Only accept a secret containing the .p12 itself, never a remote URL.
    [[ "$CSC_LINK" =~ ^[A-Za-z0-9+/]+={0,2}$ && ${#CSC_LINK} -gt 2048 ]] || fail "CSC_LINK must be a base64 .p12"
    [[ "$APPLE_API_KEY_BASE64" =~ ^[A-Za-z0-9+/]+={0,2}$ ]] || fail "expected a base64 Apple API key"
    [[ "$APPLE_API_KEY_ID" =~ ^[A-Za-z0-9]+$ ]] || fail "invalid Apple API key ID"
    [[ "$APPLE_API_ISSUER" =~ ^[0-9a-fA-F-]{36}$ ]] || fail "invalid Apple API issuer"
    export -n CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY_BASE64
fi
[[ $(uname -s) == Darwin && $(uname -m) == "$machine" ]] || fail "requires native $machine macOS"
umask 077
scratch=$(mktemp -d "${TMPDIR:-/tmp}/muskeg-sign.XXXXXXXX")
mountpoint="$scratch/mount"
credentials="$scratch/credentials"
keychain=
attach_attempted=false
cleanup_credentials() {
    local result=0
    if [[ -n "$keychain" && -f "$keychain" ]] &&
        ! security delete-keychain "$keychain" >/dev/null 2>&1; then
        security lock-keychain "$keychain" >/dev/null 2>&1 || true
        result=1
    fi
    rm -rf -- "$credentials" || result=1
    return "$result"
}

cleanup() {
    local result=$?
    trap - EXIT
    if ! cleanup_credentials; then
        echo "macOS distribution: signing credential cleanup failed" >&2
        result=1
    fi
    if "$attach_attempted" && ! hdiutil detach "$mountpoint" >/dev/null &&
        ! hdiutil detach -force "$mountpoint" >/dev/null; then
        # An unsuccessful attach may still have mounted the image. Remove only
        # known siblings until the mount is confirmed detached.
        rm -rf -- "$scratch/zip" "$scratch/binaries" "$scratch/notary.json" "$scratch/app-version" || true
        rmdir "$mountpoint" "$scratch" 2>/dev/null || true
        echo "macOS distribution: disk image detach failed" >&2
        exit 1
    fi
    rm -rf -- "$scratch" || result=1
    exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

requirement="anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"$MACOS_SIGNING_TEAM_ID\""
verify_app() {
    local app=$1 details binary format
    [[ -d "$app" && ! -L "$app" ]] || fail "app bundle missing"
    codesign --verify --deep --strict "$app"
    codesign --verify --strict --test-requirement="identifier \"ca.pocotech.muskeg-hub\" and $requirement" "$app"
    plutil -extract CFBundleShortVersionString raw -expect string -n -o - "$app/Contents/Info.plist" > "$scratch/app-version" ||
        fail "missing or invalid CFBundleShortVersionString"
    printf '%s' "$expected_version" | cmp -s - "$scratch/app-version" ||
        fail "app version does not match MACOS_EXPECTED_VERSION"
    details=$(codesign -dv --verbose=4 "$app" 2>&1)
    [[ "$details" == *"(runtime)"* && "$details" == *"Timestamp="* ]] || fail "app needs hardened runtime and a secure timestamp"
    [[ $(lipo -archs "$app/Contents/MacOS/Muskeg Hub") == "$machine" ]] || fail "incorrect app architecture"
    # Deep verification does not discover every tool under Contents/Resources.
    find "$app/Contents" -type f -print0 > "$scratch/binaries"
    while IFS= read -r -d "" binary; do
        format=$(file -b "$binary")
        case "$format" in
            Mach-O*)
                lipo "$binary" -verify_arch "$machine"
                codesign --verify --strict --test-requirement="$requirement" "$binary"
                ;;
        esac
    done < "$scratch/binaries"
    xcrun stapler validate "$app"
    spctl --assess --type execute --verbose=2 "$app"
}

electron_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if [[ "$action" == sign ]]; then
    release_dir="$electron_dir/release"
    [[ ! -e "$electron_dir/electron-builder.env" && ! -L "$electron_dir/electron-builder.env" ]] ||
        fail "protected signing requires a clean electron-builder environment"
    mkdir "$credentials"
    keychain="$credentials/signing.keychain-db"
    app_key="$credentials/AuthKey.p8"
    certificate="$credentials/identity.p12"
    printf '%s' "$CSC_LINK" | base64 -D > "$certificate"
    printf '%s' "$APPLE_API_KEY_BASE64" | base64 -D > "$app_key"
    openssl pkey -in "$app_key" -passin pass: -noout
    keychain_password=$(openssl rand -base64 32)
    # app-builder-lib 26.18.1 selects CSC_KEYCHAIN when CSC_LINK is absent.
    # Own the import so every step is covered by our trap. macOS registers
    # and removes this one keychain on create/delete.
    security create-keychain -p "$keychain_password" "$keychain" >/dev/null 2>&1 || fail "cannot create signing keychain"
    security unlock-keychain -p "$keychain_password" "$keychain" >/dev/null 2>&1 || fail "cannot unlock signing keychain"
    security import "$certificate" -k "$keychain" -f pkcs12 -T /usr/bin/codesign -P "$CSC_KEY_PASSWORD" \
        >/dev/null 2>&1 || fail "cannot import signing certificate"
    security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" \
        >/dev/null 2>&1 || fail "cannot set signing key permissions"
    rm -f -- "$certificate"
    unset CSC_LINK CSC_KEY_PASSWORD keychain_password
    export CSC_KEYCHAIN="$keychain"
    export APPLE_API_KEY="$app_key"
    unset APPLE_API_KEY_BASE64 APPLE_ID APPLE_APP_SPECIFIC_PASSWORD APPLE_TEAM_ID APPLE_KEYCHAIN APPLE_KEYCHAIN_PROFILE CSC_NAME
    (
        cd "$electron_dir"
        CSC_IDENTITY_AUTO_DISCOVERY=true ../../node_modules/.bin/electron-builder \
            --mac dmg zip "--$arch" --publish never -c.forceCodeSigning=true \
            -c.mac.hardenedRuntime=true -c.mac.notarize=true -c.dmg.sign=true -c.dmg.writeUpdateInfo=false \
            -c.mac.entitlementsInherit=build/entitlements.mac.inherit.plist \
            -c.mac.sign="$electron_dir/scripts/macos-sign.cjs"
    )
    security delete-keychain "$keychain" >/dev/null 2>&1 || fail "cannot delete signing keychain"
    keychain=
    unset CSC_KEYCHAIN
    dmg="$release_dir/Muskeg-Hub-$arch.dmg"
    codesign --verify --strict --test-requirement="$requirement" "$dmg"
    xcrun notarytool submit "$dmg" --key "$app_key" --key-id "$APPLE_API_KEY_ID" \
        --issuer "$APPLE_API_ISSUER" --wait --output-format json > "$scratch/notary.json"
    [[ $(plutil -extract status raw -o - "$scratch/notary.json") == Accepted ]] || fail "Apple did not accept the DMG"
    xcrun stapler staple "$dmg"
    unset APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER
    cleanup_credentials || fail "signing credential cleanup failed"
else
    release_dir=$3
fi

dmg="$release_dir/Muskeg-Hub-$arch.dmg"
zip="$release_dir/Muskeg-Hub-$arch.zip"
[[ -f "$dmg" && -f "$zip" && ! -L "$dmg" && ! -L "$zip" ]] || fail "missing final DMG or ZIP"
codesign --verify --strict --test-requirement="$requirement" "$dmg"
xcrun stapler validate "$dmg"
spctl --assess --type open --context context:primary-signature --verbose=2 "$dmg"
mkdir "$mountpoint" "$scratch/zip"
attach_attempted=true
hdiutil attach "$dmg" -nobrowse -readonly -mountpoint "$mountpoint" >/dev/null
python3 "$electron_dir/scripts/check-macos-zip.py" "$zip"
ditto -x -k "$zip" "$scratch/zip"
verify_app "$mountpoint/Muskeg Hub.app"
verify_app "$scratch/zip/Muskeg Hub.app"

if [[ "$action" == sign ]]; then
    (
        cd "$electron_dir/../.."
        bun run scripts/check-bundle-telemetry.ts "$scratch/zip/Muskeg Hub.app/Contents/Resources/app/dist"
    )
fi

# Compare the signed app identities inside the two distribution containers.
dmg_cdhash=$(codesign -dv --verbose=4 "$mountpoint/Muskeg Hub.app" 2>&1 | sed -n 's/^CDHash=//p')
zip_cdhash=$(codesign -dv --verbose=4 "$scratch/zip/Muskeg Hub.app" 2>&1 | sed -n 's/^CDHash=//p')
[[ -n "$dmg_cdhash" && "$dmg_cdhash" == "$zip_cdhash" ]] || fail "DMG and ZIP contain different signed apps"
