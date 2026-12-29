#!/bin/bash
set -eo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ELECTRON_DIR="$(dirname "$SCRIPT_DIR")"
ROOT_DIR="$(dirname "$(dirname "$ELECTRON_DIR")")"

# Helper function to check required file/directory exists
require_path() {
    local path="$1"
    local description="$2"
    local hint="$3"

    if [ ! -e "$path" ]; then
        echo "ERROR: $description not found at $path"
        [ -n "$hint" ] && echo "$hint"
        exit 1
    fi
}

# Parse arguments
ARCH="arm64"
PREPARE_ONLY=false

show_help() {
    cat << EOF
Usage: build-dmg.sh [arm64|x64] [--prepare-only]

Arguments:
  arm64|x64    Target architecture (default: arm64)

  --prepare-only  Stage build inputs for the protected signing step

The upstream --upload/--latest/--script options are disabled in Muskeg Hub.
EOF
    exit 0
}

while [[ $# -gt 0 ]]; do
    case $1 in
        arm64|x64)     ARCH="$1"; shift ;;
        --prepare-only) PREPARE_ONLY=true; shift ;;
        --upload|--latest|--script)
            # Uploading went to upstream's release bucket via scripts/upload.ts, which this
            # fork does not ship. Publish by attaching release/ artifacts to a GitHub release.
            echo "ERROR: $1 is not supported in Muskeg Hub (no upstream S3 upload)."
            echo "Attach the files in apps/electron/release/ to a GitHub release instead."
            exit 1
            ;;
        -h|--help)     show_help ;;
        *)
            echo "Unknown option: $1"
            echo "Run with --help for usage"
            exit 1
            ;;
    esac
done

# Native package installs provide architecture-specific ripgrep, Codex and N-API dependencies.
case "${ARCH}" in
    arm64) MACHINE=arm64 ;;
    x64) MACHINE=x86_64 ;;
esac
if [[ $(uname -s) != Darwin || $(uname -m) != "$MACHINE" ]]; then
    echo "ERROR: ${ARCH} packaging requires a native ${MACHINE} Mac." >&2
    exit 1
fi

# Configuration
BUN_VERSION="bun-v1.3.9"  # Pinned version for reproducible builds

echo "=== Building Muskeg Hub DMG (${ARCH}) using electron-builder ==="
# 1. Clean previous build artifacts
echo "Cleaning previous builds..."
rm -rf "$ELECTRON_DIR/vendor"
rm -rf "$ELECTRON_DIR/node_modules/@anthropic-ai"
rm -rf "$ELECTRON_DIR/packages"
rm -rf "$ELECTRON_DIR/release"

# 2. Install dependencies
echo "Installing dependencies..."
cd "$ROOT_DIR"
bun install --frozen-lockfile

# 3. Download Bun binary with checksum verification
echo "Downloading Bun ${BUN_VERSION} for darwin-${ARCH}..."
mkdir -p "$ELECTRON_DIR/vendor/bun"
BUN_DOWNLOAD="bun-darwin-$([ "$ARCH" = "arm64" ] && echo "aarch64" || echo "x64")"

# Create temp directory to avoid race conditions
TEMP_DIR=$(mktemp -d)
trap "rm -rf $TEMP_DIR" EXIT

# Download binary and checksums
curl -fSL "https://github.com/oven-sh/bun/releases/download/${BUN_VERSION}/${BUN_DOWNLOAD}.zip" -o "$TEMP_DIR/${BUN_DOWNLOAD}.zip"
curl -fSL "https://github.com/oven-sh/bun/releases/download/${BUN_VERSION}/SHASUMS256.txt" -o "$TEMP_DIR/SHASUMS256.txt"

# Verify checksum
echo "Verifying checksum..."
cd "$TEMP_DIR"
grep "${BUN_DOWNLOAD}.zip" SHASUMS256.txt | shasum -a 256 -c -
cd - > /dev/null

# Extract and install
unzip -o "$TEMP_DIR/${BUN_DOWNLOAD}.zip" -d "$TEMP_DIR"
cp "$TEMP_DIR/${BUN_DOWNLOAD}/bun" "$ELECTRON_DIR/vendor/bun/"
chmod +x "$ELECTRON_DIR/vendor/bun/bun"

CODEX_SOURCE="$ROOT_DIR/node_modules/@openai/codex-darwin-${ARCH}"
CODEX_MACHINE="$MACHINE"
if [ "$ARCH" = arm64 ]; then CODEX_MACHINE=aarch64; fi
CODEX_VENDOR="$CODEX_SOURCE/vendor/${CODEX_MACHINE}-apple-darwin"
require_path "$CODEX_SOURCE/package.json" "Codex platform package" "Install locked optional dependencies."
require_path "$CODEX_VENDOR/codex-package.json" "Codex vendor manifest"
require_path "$CODEX_VENDOR/bin/codex" "Codex binary"

# 4. Copy SDK from root node_modules (monorepo hoisting)
# Note: The SDK is hoisted to root node_modules by the package manager.
# We copy it here because electron-builder only sees apps/electron/.
#
# Since SDK 0.2.113 the SDK split into a thin core + per-platform binary
# package. We bundle:
#   1. The core (`claude-agent-sdk`) — universal sdk.mjs + types.
#   2. The matching arch's binary package, copied to a stable alias path
#      `claude-agent-sdk-binary/` so the electron-builder.yml entry stays
#      arch-agnostic and the runtime resolver finds it regardless of host
#      arch at build time.
SDK_SOURCE="$ROOT_DIR/node_modules/@anthropic-ai/claude-agent-sdk"
require_path "$SDK_SOURCE" "SDK core" "Run 'bun install' from the repository root first."
echo "Copying SDK core..."
mkdir -p "$ELECTRON_DIR/node_modules/@anthropic-ai"
rm -rf "$ELECTRON_DIR/node_modules/@anthropic-ai/claude-agent-sdk"
cp -r "$SDK_SOURCE" "$ELECTRON_DIR/node_modules/@anthropic-ai/"

# 4a. Use the architecture-specific package installed by the frozen lockfile.
SDK_BIN_PKG="claude-agent-sdk-darwin-${ARCH}"
SDK_BIN_SOURCE="$ROOT_DIR/node_modules/@anthropic-ai/${SDK_BIN_PKG}"
require_path "$SDK_BIN_SOURCE" "SDK native binary package (${SDK_BIN_PKG})" \
    "Install locked optional dependencies on the target architecture."

echo "Staging SDK native binary as claude-agent-sdk-binary alias..."
ALIAS_DEST="$ELECTRON_DIR/node_modules/@anthropic-ai/claude-agent-sdk-binary"
rm -rf "$ALIAS_DEST"
mkdir -p "$ALIAS_DEST"
cp -r "$SDK_BIN_SOURCE/." "$ALIAS_DEST/"
chmod +x "$ALIAS_DEST/claude"

# Sanity check: native binary should be ~210 MB. Anything dramatically smaller
# indicates a botched copy / wrong tarball.
BIN_SIZE=$(stat -f%z "$ALIAS_DEST/claude" 2>/dev/null || stat -c%s "$ALIAS_DEST/claude")
if [ "$BIN_SIZE" -lt 50000000 ]; then
    echo "ERROR: claude binary at $ALIAS_DEST/claude is only ${BIN_SIZE} bytes (expected ~210 MB)"
    exit 1
fi
echo "  Native binary: $((BIN_SIZE / 1024 / 1024)) MB"

# 5. Copy ripgrep (was previously bundled inside the SDK at vendor/ripgrep/;
#    moved out in 0.2.113. Search service still needs the binary directly.)
RG_SOURCE="$ROOT_DIR/node_modules/@vscode/ripgrep"
require_path "$RG_SOURCE" "@vscode/ripgrep" "Run 'bun install' and 'bun pm trust @vscode/ripgrep' first."
require_path "$RG_SOURCE/bin/rg" "ripgrep binary" "@vscode/ripgrep postinstall did not run."
echo "Copying @vscode/ripgrep..."
mkdir -p "$ELECTRON_DIR/node_modules/@vscode"
rm -rf "$ELECTRON_DIR/node_modules/@vscode/ripgrep"
cp -r "$RG_SOURCE" "$ELECTRON_DIR/node_modules/@vscode/"

# 6. Copy network interceptor sources.
#    NOTE (Phase 1 of SDK uplift): the Claude native binary doesn't accept
#    Bun's --preload, so the Claude code path no longer uses these. They're
#    still needed for the **Pi** subprocess (runs on Bun, accepts --preload).
#    Phase 2 will reintroduce equivalent functionality for Claude via SDK
#    hooks or a local proxy.
INTERCEPTOR_SOURCE="$ROOT_DIR/packages/shared/src/unified-network-interceptor.ts"
require_path "$INTERCEPTOR_SOURCE" "Interceptor" "Ensure packages/shared/src/unified-network-interceptor.ts exists."
echo "Copying interceptor (for Pi subprocess)..."
mkdir -p "$ELECTRON_DIR/packages/shared/src"
cp "$INTERCEPTOR_SOURCE" "$ELECTRON_DIR/packages/shared/src/"
for dep in interceptor-common.ts feature-flags.ts interceptor-request-utils.ts; do
  if [ -f "$ROOT_DIR/packages/shared/src/$dep" ]; then
    cp "$ROOT_DIR/packages/shared/src/$dep" "$ELECTRON_DIR/packages/shared/src/"
  fi
done

# 6. Build Electron app
echo "Building Electron app..."
cd "$ROOT_DIR"
bun run electron:build

# Match the Windows and Linux packaging layout for the bundled Pi subprocess.
# Keep this list in sync with BUNDLE_FILES in packages/pi-agent-server/build.ts.
PI_SOURCE="$ROOT_DIR/packages/pi-agent-server/dist"
PI_DEST="$ELECTRON_DIR/resources/pi-agent-server"
PI_FILES=(index.js image-resize-worker.js photon_rs_bg.wasm)
for file in "${PI_FILES[@]}"; do
    require_path "$PI_SOURCE/$file" "Pi agent server bundle file $file"
done
rm -rf "$PI_DEST"
mkdir -p "$PI_DEST"
for file in "${PI_FILES[@]}"; do
    cp "$PI_SOURCE/$file" "$PI_DEST/"
done

# 7. Package with electron-builder
echo "Packaging app with electron-builder..."
cd "$ELECTRON_DIR"

if [ "$PREPARE_ONLY" = true ]; then
    exit 0
fi

# The local and workflow dry-run path always uses ad hoc signatures.
env -u CSC_LINK -u CSC_KEY_PASSWORD -u CSC_NAME \
    CSC_IDENTITY_AUTO_DISCOVERY=false ../../node_modules/.bin/electron-builder \
    --mac dmg zip "--${ARCH}" --publish never -c.mac.identity=- -c.mac.hardenedRuntime=false \
    -c.mac.notarize=false -c.dmg.sign=false -c.dmg.writeUpdateInfo=false

# 8. Verify the DMG was built
# electron-builder.yml uses artifactName to output: Muskeg-Hub-${arch}.dmg
DMG_NAME="Muskeg-Hub-${ARCH}.dmg"
DMG_PATH="$ELECTRON_DIR/release/$DMG_NAME"

if [ ! -f "$DMG_PATH" ]; then
    echo "ERROR: Expected DMG not found at $DMG_PATH"
    echo "Contents of release directory:"
    ls -la "$ELECTRON_DIR/release/"
    exit 1
fi

# 8a. No Sentry DSN may be baked into the packaged app.
#     Set MUSKEG_ALLOW_SENTRY=1 to allow one on purpose. See scripts/check-bundle-telemetry.ts.
echo "Checking the packaged app for a baked-in Sentry DSN..."
UNPACKED=mac
if [ "$ARCH" = arm64 ]; then UNPACKED=mac-arm64; fi
APP_BUNDLE="$ELECTRON_DIR/release/$UNPACKED/Muskeg Hub.app"
require_path "$APP_BUNDLE" "macOS app bundle"
require_path "$ELECTRON_DIR/release/Muskeg-Hub-${ARCH}.zip" "macOS updater ZIP"
(cd "$ROOT_DIR" && bun run scripts/check-bundle-telemetry.ts "$APP_BUNDLE/Contents/Resources/app/dist")

echo ""
echo "=== Build Complete ==="
echo "DMG: $ELECTRON_DIR/release/${DMG_NAME}"
echo "Size: $(du -h "$ELECTRON_DIR/release/${DMG_NAME}" | cut -f1)"
