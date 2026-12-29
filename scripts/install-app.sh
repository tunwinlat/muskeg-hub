#!/bin/bash
# Muskeg Hub installer (macOS / Linux)
#
# Downloads the latest release from this fork's GitHub Releases and verifies it against the
# electron-builder update manifest (latest-mac.yml / latest-linux.yml) attached to the release.
#
# Usage: curl -fsSL https://raw.githubusercontent.com/tunwinlat/muskeg-hub/main/scripts/install-app.sh | bash

set -e

REPO="tunwinlat/muskeg-hub"
# GitHub redirects /releases/latest/download/<asset> to the newest non-prerelease release.
VERSIONS_URL="https://github.com/${REPO}/releases/latest/download"
BUILD_FROM_SOURCE_URL="https://github.com/${REPO}#readme"
DOWNLOAD_DIR="$HOME/.craft-agent/downloads"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
BLUE='\033[0;34m'
BOLD='\033[1m'
NC='\033[0m' # No Color

info() { printf "%b\n" "${BLUE}>${NC} $1"; }
success() { printf "%b\n" "${GREEN}>${NC} $1"; }
warn() { printf "%b\n" "${YELLOW}!${NC} $1"; }
error() { printf "%b\n" "${RED}x${NC} $1"; exit 1; }

# Detect OS
OS="$(uname -s)"
case "$OS" in
    Darwin) OS_TYPE="darwin" ;;
    Linux)  OS_TYPE="linux" ;;
    *)      error "Unsupported operating system: $OS" ;;
esac

# Check for required dependencies
DOWNLOADER=""
if command -v curl >/dev/null 2>&1; then
    DOWNLOADER="curl"
elif command -v wget >/dev/null 2>&1; then
    DOWNLOADER="wget"
else
    error "Either curl or wget is required but neither is installed"
fi

# Check if yq is available (optional, for YAML parsing)
HAS_YQ=false
if command -v yq >/dev/null 2>&1; then
    HAS_YQ=true
fi

# Download function that works with both curl and wget
# Usage: download_file <url> [output_file] [show_progress]
download_file() {
    local url="$1"
    local output="$2"
    local show_progress="${3:-false}"

    if [ "$DOWNLOADER" = "curl" ]; then
        if [ -n "$output" ]; then
            if [ "$show_progress" = "true" ]; then
                curl -fL --progress-bar -o "$output" "$url"
            else
                curl -fsSL -o "$output" "$url"
            fi
        else
            curl -fsSL "$url"
        fi
    elif [ "$DOWNLOADER" = "wget" ]; then
        if [ -n "$output" ]; then
            if [ "$show_progress" = "true" ]; then
                wget --show-progress -q -O "$output" "$url"
            else
                wget -q -O "$output" "$url"
            fi
        else
            wget -q -O - "$url"
        fi
    else
        return 1
    fi
}

# Extract sha512 from YAML for a specific architecture
# YAML format: files array with url, sha512, arch fields
get_sha512_from_yaml() {
    local yaml="$1"
    local target_arch="$2"

    # Find the line with the target arch and extract sha512 from preceding lines
    local in_target_block=false
    local sha512=""

    while IFS= read -r line; do
        # Check if we're entering a new file entry
        if [[ $line =~ ^[[:space:]]*-[[:space:]]*url: ]]; then
            in_target_block=false
            sha512=""
        fi
        # Extract sha512
        if [[ $line =~ sha512:[[:space:]]*(.+) ]]; then
            sha512="${BASH_REMATCH[1]}"
        fi
        # Check arch
        if [[ $line =~ arch:[[:space:]]*(.+) ]]; then
            local arch="${BASH_REMATCH[1]}"
            if [ "$arch" = "$target_arch" ] && [ -n "$sha512" ]; then
                echo "$sha512"
                return 0
            fi
        fi
    done <<< "$yaml"

    return 1
}

# Extract filename from YAML for a specific architecture
get_filename_from_yaml() {
    local yaml="$1"
    local target_arch="$2"

    local url=""

    while IFS= read -r line; do
        # Check if we're entering a new file entry
        if [[ $line =~ ^[[:space:]]*-[[:space:]]*url:[[:space:]]*(.+) ]]; then
            url="${BASH_REMATCH[1]}"
        fi
        # Check arch
        if [[ $line =~ arch:[[:space:]]*(.+) ]]; then
            local arch="${BASH_REMATCH[1]}"
            if [ "$arch" = "$target_arch" ] && [ -n "$url" ]; then
                echo "$url"
                return 0
            fi
        fi
    done <<< "$yaml"

    return 1
}

# Match an exact ZIP entry in the block-style manifest emitted by macos-manifest.ts.
get_mac_checksum() {
    local manifest="$1" filename="$2"
    printf '%s\n' "$manifest" | awk -v filename="$filename" '
        function finish() {
            if (url == filename) {
                matches++
                if (digests == 1) result = digest
                else invalid = 1
            }
            url = digest = ""
            digests = 0
        }
        function field(key, value) {
            sub(/^[[:space:]]+/, "", value)
            sub(/[[:space:]]+$/, "", value)
            if (key == "url") url = value
            if (key == "sha512") { digest = value; digests++ }
        }
        /^files:[[:space:]]*$/ { in_files = 1; next }
        in_files && /^[^[:space:]-]/ { finish(); in_files = 0 }
        in_files && /^[[:space:]]*-[[:space:]]*url:/ {
            finish()
            sub(/^[[:space:]]*-[[:space:]]*url:/, "")
            field("url", $0)
            next
        }
        in_files && /^[[:space:]]+sha512:/ {
            sub(/^[[:space:]]+sha512:/, "")
            field("sha512", $0)
        }
        END {
            finish()
            if (!invalid && matches == 1) print result
            else exit 1
        }
    '
}

install_mac() (
    local filename="Muskeg-Hub-$arch.zip"
    local dest="$INSTALL_DIR/$APP_NAME"
    local manifest checksum actual work candidate backup details team old_team
    local lock="$INSTALL_DIR/.muskeg-install.lock" locked=false
    local requirement='identifier "ca.pocotech.muskeg-hub" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'
    info "Fetching release info for darwin-$arch..."
    manifest=$(download_file "$VERSIONS_URL/latest-mac.yml") ||
        error "No macOS release manifest found. Build from source at $BUILD_FROM_SOURCE_URL"
    checksum=$(get_mac_checksum "$manifest" "$filename") ||
        error "Expected one $filename entry in latest-mac.yml"
    [[ "$checksum" =~ ^[A-Za-z0-9+/]{86}==$ ]] ||
        error "Invalid SHA-512 digest for $filename"

    # Stage on the destination filesystem so replacement and recovery can use renames.
    work=$(mktemp -d "$INSTALL_DIR/.muskeg-install.XXXXXXXX") ||
        error "Cannot stage an installation in $INSTALL_DIR"
    candidate="$work/new/$APP_NAME"
    backup="$work/previous"
    cleanup_mac() {
        local status=$?
        trap - EXIT
        if [ -d "$backup/$APP_NAME" ] && [ ! -e "$dest" ] && [ ! -L "$dest" ]; then
            if ! mv "$backup/$APP_NAME" "$dest"; then
                warn "Previous installation is available at $backup/$APP_NAME"
                rmdir "$lock"
                exit 1
            fi
        elif [ "$status" -ne 0 ] && [ -d "$backup/$APP_NAME" ]; then
            warn "Previous installation is available at $backup/$APP_NAME"
            rmdir "$lock"
            exit "$status"
        fi
        rm -rf -- "$work"
        if "$locked"; then rmdir "$lock"; fi
        exit "$status"
    }
    trap cleanup_mac EXIT
    trap 'exit 130' INT
    trap 'exit 143' TERM

    info "Downloading $filename..."
    download_file "$VERSIONS_URL/$filename" "$work/$filename" true || error "Download failed"
    actual=$(shasum -a 512 "$work/$filename" | cut -d' ' -f1 | xxd -r -p | base64 | tr -d '\n')
    [ "$actual" = "$checksum" ] || error "Checksum verification failed for $filename"

    mkdir "$work/new" "$backup"
    ditto --qtn -x -k "$work/$filename" "$work/new" || error "Could not extract the Mac release"
    [ -d "$candidate" ] && [ ! -L "$candidate" ] || error "Expected $APP_NAME in $filename"
    codesign --verify --deep --strict "$candidate" || error "App signature verification failed"
    [ "$(plutil -extract CFBundleIdentifier raw -o - "$candidate/Contents/Info.plist")" = ca.pocotech.muskeg-hub ] ||
        error "App Info.plist does not identify Muskeg Hub"
    codesign --verify --strict --test-requirement="$requirement" "$candidate" ||
        error "App must use the Muskeg Hub bundle ID and a Developer ID Application signature"
    details=$(codesign -dv --verbose=4 "$candidate" 2>&1) || error "Could not inspect app signature"
    team=$(printf '%s\n' "$details" | sed -n 's/^TeamIdentifier=//p')
    [[ "$team" =~ ^[A-Z0-9]{10}$ ]] || error "App signature is missing its Apple Team ID"
    local machine=x86_64
    [ "$arch" != arm64 ] || machine=arm64
    [ "$(lipo -archs "$candidate/Contents/MacOS/Muskeg Hub")" = "$machine" ] ||
        error "App executable does not match $arch"
    xcrun stapler validate "$candidate" || error "App notarization ticket is missing or invalid"
    spctl --assess --type execute "$candidate" || error "Gatekeeper rejected the app"

    mkdir "$lock" || error "Another Muskeg Hub installation is in progress"
    locked=true
    [ ! -L "$dest" ] || error "Existing installation is a symbolic link"
    if [ -e "$dest" ]; then
        [ -d "$dest" ] || error "Existing installation is not an app directory"
        if codesign --verify --strict --test-requirement="$requirement" "$dest" >/dev/null 2>&1; then
            details=$(codesign -dv --verbose=4 "$dest" 2>&1) || error "Could not inspect installed app signature"
            old_team=$(printf '%s\n' "$details" | sed -n 's/^TeamIdentifier=//p')
            [ "$team" = "$old_team" ] || error "Release signing team differs from the installed app"
        fi
    fi
    if pgrep -x "Muskeg Hub" >/dev/null 2>&1; then
        error "Quit Muskeg Hub before installing"
    fi
    if [ -d "$dest" ]; then
        mv "$dest" "$backup/$APP_NAME" || error "Could not back up existing installation"
    fi
    mv "$candidate" "$dest" || error "Could not install the verified app"
    success "Muskeg Hub installed at $dest"
)

# Detect architecture
case "$(uname -m)" in
    x86_64|amd64) arch="x64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) error "Unsupported architecture: $(uname -m)" ;;
esac

# A translated shell on Apple Silicon still installs the native build.
if [ "$OS_TYPE" = "darwin" ]; then
    if [ "$arch" = x64 ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
        arch=arm64
    fi
    APP_NAME="Muskeg Hub.app"
    INSTALL_DIR="/Applications"
    install_mac
    exit
fi

# Linux only supports x64 currently
if [ "$arch" != "x64" ]; then
    error "Linux currently only supports x64 architecture. Your architecture: $arch"
fi
platform="linux-${arch}"
APP_NAME="Muskeg-Hub-x64.AppImage"
INSTALL_DIR="$HOME/.local/bin"
ext="AppImage"
yml_file="latest-linux.yml"

echo ""
info "Detected platform: $platform"

mkdir -p "$DOWNLOAD_DIR"
mkdir -p "$INSTALL_DIR"

# Fetch the YAML manifest attached to the latest GitHub release
info "Fetching release info..."
if ! manifest_yaml=$(download_file "$VERSIONS_URL/$yml_file") || [ -z "$manifest_yaml" ]; then
    error "No Muskeg Hub release with $yml_file was found at https://github.com/${REPO}/releases\n  Muskeg Hub does not publish prebuilt apps yet. Build it from source instead:\n    ${BUILD_FROM_SOURCE_URL}"
fi

# Extract version from YAML manifest
if [ "$HAS_YQ" = true ]; then
    version=$(echo "$manifest_yaml" | yq -r '.version // empty')
else
    version=$(echo "$manifest_yaml" | grep -m1 '^version:' | sed 's/^version:[[:space:]]*//')
fi

if [ -z "$version" ]; then
    error "Failed to extract version from manifest"
fi

info "Latest version: $version"

# Extract sha512 and filename for our architecture
if [ "$HAS_YQ" = true ]; then
    checksum=$(echo "$manifest_yaml" | yq -r ".files[] | select(.arch == \"$arch\") | .sha512")
    filename=$(echo "$manifest_yaml" | yq -r ".files[] | select(.arch == \"$arch\") | .url")
else
    checksum=$(get_sha512_from_yaml "$manifest_yaml" "$arch")
    filename=$(get_filename_from_yaml "$manifest_yaml" "$arch")
fi

# Manifests generated by electron-builder (Muskeg Hub releases, see docs/releasing.md) have no
# per-file `arch:` field: each latest*.yml describes one platform+arch, so use its first file.
if [ -z "$checksum" ]; then
    if [ "$HAS_YQ" = true ]; then
        checksum=$(echo "$manifest_yaml" | yq -r '.files[0].sha512 // empty')
        filename=$(echo "$manifest_yaml" | yq -r '.files[0].url // empty')
    else
        checksum=$(echo "$manifest_yaml" | grep -m1 -E '^[[:space:]]+sha512:' | sed 's/^[[:space:]]*sha512:[[:space:]]*//')
        filename=$(echo "$manifest_yaml" | grep -m1 -E '^[[:space:]]*-[[:space:]]*url:' | sed 's/^[[:space:]]*-[[:space:]]*url:[[:space:]]*//')
    fi
fi

# Validate checksum format (SHA512 base64 = 88 characters)
if [ -z "$checksum" ] || [ ${#checksum} -lt 80 ]; then
    error "Architecture $arch not found in $yml_file"
fi

# Use default filename if not found
if [ -z "$filename" ]; then
    filename="Muskeg-Hub-${arch}.${ext}"
fi

info "Expected sha512: ${checksum:0:20}..."

# Download installer
installer_url="$VERSIONS_URL/$filename"
installer_path="$DOWNLOAD_DIR/$filename"

info "Downloading $filename..."
echo ""
if ! download_file "$installer_url" "$installer_path" true; then
    rm -f "$installer_path"
    error "Download failed"
fi
echo ""

# Verify checksum (sha512, base64 encoded)
info "Verifying checksum..."
# Linux: sha512sum outputs hex, convert to base64
actual=$(sha512sum "$installer_path" | cut -d' ' -f1 | xxd -r -p | base64 | tr -d '\n')

if [ "$actual" != "$checksum" ]; then
    rm -f "$installer_path"
    error "Checksum verification failed\n  Expected: $checksum\n  Actual:   $actual"
fi

success "Checksum verified!"

    # Linux installation
    appimage_path="$installer_path"

    # Paths (~/.craft-agent is the app's internal state dir and is kept on purpose)
    APP_DIR="$HOME/.craft-agent/app"
    WRAPPER_PATH="$INSTALL_DIR/muskeg-hub"
    APPIMAGE_INSTALL_PATH="$APP_DIR/Muskeg-Hub-x64.AppImage"

    # Kill the app if it's running
    if pgrep -f "Muskeg-Hub.*AppImage" >/dev/null 2>&1; then
        info "Stopping Muskeg Hub..."
        pkill -f "Muskeg-Hub.*AppImage" 2>/dev/null || true
        sleep 2
    fi

    # Create directories
    mkdir -p "$APP_DIR"
    mkdir -p "$INSTALL_DIR"

    # Remove existing AppImage
    [ -f "$APPIMAGE_INSTALL_PATH" ] && rm -f "$APPIMAGE_INSTALL_PATH"

    # Install AppImage
    info "Installing AppImage to $APP_DIR..."
    mv "$appimage_path" "$APPIMAGE_INSTALL_PATH"
    chmod +x "$APPIMAGE_INSTALL_PATH"

    # Create wrapper script
    info "Creating launcher at $WRAPPER_PATH..."
    cat > "$WRAPPER_PATH" << 'WRAPPER_EOF'
#!/bin/bash
# Muskeg Hub launcher - handles Linux-specific AppImage issues

APPIMAGE_PATH="$HOME/.craft-agent/app/Muskeg-Hub-x64.AppImage"
ELECTRON_CACHE="$HOME/.config/@craft-agent"
ELECTRON_CACHE_ALT="$HOME/.cache/@craft-agent"

# Verify AppImage exists
if [ ! -f "$APPIMAGE_PATH" ]; then
    echo "Error: Muskeg Hub not found at $APPIMAGE_PATH"
    echo "Reinstall: curl -fsSL https://raw.githubusercontent.com/tunwinlat/muskeg-hub/main/scripts/install-app.sh | bash"
    exit 1
fi

# Ensure DISPLAY is set (required for X11)
if [ -z "$DISPLAY" ]; then
    export DISPLAY=:0.0
fi

# Clear stale cache referencing AppImage mount paths
# AppImage creates a new /tmp/.mount_Muskeg-XXXX each launch, so any cached path is stale
for cache_dir in "$ELECTRON_CACHE" "$ELECTRON_CACHE_ALT"; do
    if [ -d "$cache_dir" ] && grep -rq '/tmp/\.mount_Muskeg' "$cache_dir" 2>/dev/null; then
        rm -rf "$cache_dir"
    fi
done

# Tell the app where its AppImage lives (used by electron-updater if auto-update is re-enabled)
export APPIMAGE="$APPIMAGE_PATH"

# No --no-sandbox: the app runs with Chromium's sandbox wherever the host allows user namespaces. Where it
# doesn't (Ubuntu 23.10+ AppArmor), the AppImage's launcher turns the sandbox off itself and the app asks
# first. To opt out explicitly, export ELECTRON_DISABLE_SANDBOX=1 (README, "Linux AppImage and the Chromium sandbox").
exec "$APPIMAGE_PATH" "$@"
WRAPPER_EOF

    chmod +x "$WRAPPER_PATH"

    echo ""
    echo "─────────────────────────────────────────────────────────────────────────"
    echo ""
    success "Installation complete!"
    echo ""
    printf "%b\n" "  AppImage: ${BOLD}$APPIMAGE_INSTALL_PATH${NC}"
    printf "%b\n" "  Launcher: ${BOLD}$WRAPPER_PATH${NC}"
    echo ""
    printf "%b\n" "  Run with: ${BOLD}muskeg-hub${NC}"
    echo ""
    printf "%b\n" "  Add to PATH if needed:"
    printf "%b\n" "    ${BOLD}echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.bashrc${NC}"
    echo ""

    # FUSE check
    # The AppImage uses the static type-2 runtime (#90): it needs a fusermount3 or fusermount
    # binary and /dev/fuse, but not libfuse2.
    if ! command -v fusermount3 >/dev/null 2>&1 && ! command -v fusermount >/dev/null 2>&1; then
        warn "FUSE required but not detected."
        printf "%b\n" "  Install: ${BOLD}sudo apt install fuse3${NC} (Debian/Ubuntu)"
        printf "%b\n" "           ${BOLD}sudo dnf install fuse3${NC} (Fedora)"
    fi
