#!/bin/bash
set -euo pipefail

arch=${1:?expected arm64 or x64}
app=${2:?expected packaged app path}
case "$arch" in
    arm64) machine=arm64; codex_machine=aarch64 ;;
    x64) machine=x86_64; codex_machine=x86_64 ;;
    *) echo "Unknown Mac architecture: $arch" >&2; exit 2 ;;
esac
app=$(cd "$app" && pwd -P)
resources="$app/Contents/Resources"
codex="$resources/app/node_modules/@openai/codex-darwin-$arch/vendor/$codex_machine-apple-darwin"

need() {
    if [[ ! -s "$1" ]]; then
        echo "Missing Mac package file: $1" >&2
        exit 1
    fi
}

entries=(
    app-update.yml
    app/dist/main.cjs
    app/dist/interceptor.cjs
    app/dist/mcp-bridge.mjs
    app/dist/renderer/index.html
    app/dist/crafty-native.cjs
    app/resources/pi-agent-server/index.js
    app/resources/pi-agent-server/image-resize-worker.js
    app/resources/pi-agent-server/photon_rs_bg.wasm
    app/node_modules/@anthropic-ai/claude-agent-sdk/package.json
    messaging-whatsapp-worker/worker.cjs
)
for entry in "${entries[@]}"; do
    need "$resources/$entry"
done
need "$codex/codex-package.json"
need "$resources/app/node_modules/selection-hook/prebuilds/darwin-$arch/selection-hook.node"
test ! -e "$resources/vendor/bun"
executables=(
    "$app/Contents/MacOS/Muskeg Hub"
    "$resources/app/vendor/bun/bun"
    "$resources/app/node_modules/@anthropic-ai/claude-agent-sdk-binary/claude"
    "$resources/app/node_modules/@vscode/ripgrep/bin/rg"
    "$codex/bin/codex"
)
for executable in "${executables[@]}"; do
    need "$executable"
    test -x "$executable"
done

# Check every native payload, including helpers, addons and libraries. Record deployment
# targets for release evidence without declaring an untested minimum macOS version.
inspection_dir=$(mktemp -d "${TMPDIR:-/tmp}/muskeg-macho.XXXXXXXX")
trap 'rm -rf -- "$inspection_dir"' EXIT
while IFS= read -r -d "" binary; do
    description=$(file -b "$binary")
    [[ "$description" == Mach-O* ]] || continue
    if ! lipo "$binary" -verify_arch "$machine"; then
        echo "Wrong Mach-O architecture: $binary" >&2
        exit 1
    fi
    printf '%s [%s]\n' "${binary#"$app/"}" "$(lipo -archs "$binary")"
    # otool-classic interprets a trailing "(Renderer)" as an archive member.
    # Use a relative alias so even a parent directory containing parentheses is safe.
    ln -sf "$binary" "$inspection_dir/macho"
    (cd "$inspection_dir" && otool -arch "$machine" -l ./macho) | awk \
        '/cmd LC_BUILD_VERSION/ { build=1 } build && /minos/ {print; build=0}
         /cmd LC_VERSION_MIN_MACOSX/ { legacy=1 } legacy && /version/ {print; legacy=0}'
done < <(find "$app" -type f -print0)
