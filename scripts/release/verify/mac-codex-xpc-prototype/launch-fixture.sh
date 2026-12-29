#!/usr/bin/env bash
set -euo pipefail
test "$(uname -s)" = Darwin
root=${1:?private empty scratch directory}
receipt=${2:?receipt path}
fixture_codex=${3:-}
umask 077
mkdir "$root/outside"
app="$root/Workspace Isolation Fixture.app"
service="$app/Contents/XPCServices/IsolationExecutor.xpc"
mkdir -p "$app/Contents/MacOS" "$service/Contents/MacOS" "$service/Contents/Resources"
script=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)

plist() {
    local destination=$1 identifier=$2 executable=$3 type=$4
    shift 4
    printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict>' \
        '<key>CFBundleIdentifier</key><string>'"$identifier"'</string>' \
        '<key>CFBundleExecutable</key><string>'"$executable"'</string>' \
        '<key>CFBundlePackageType</key><string>'"$type"'</string>' \
        '<key>CFBundleVersion</key><string>1</string>' \
        '<key>CFBundleShortVersionString</key><string>0.1</string>' "$@" \
        '</dict></plist>' > "$destination"
}
plist "$app/Contents/Info.plist" ca.pocotech.muskeg.isolationfixture IsolationHost APPL '<key>LSUIElement</key><true/>'
plist "$service/Contents/Info.plist" ca.pocotech.muskeg.isolationfixture.executor IsolationExecutor 'XPC!' \
    '<key>XPCService</key><dict><key>ServiceType</key><string>Application</string></dict>'
printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict>' \
    '<key>com.apple.security.app-sandbox</key><true/>' '</dict></plist>' > "$root/entitlements.plist"

xcrun clang -fobjc-arc -mmacosx-version-min=15.0 -framework Foundation -framework Security \
    -DPROBE_EXECUTOR=1 "$script/fixture.m" -o "$service/Contents/MacOS/IsolationExecutor"
xcrun clang -fobjc-arc -mmacosx-version-min=15.0 -framework Foundation -framework Security \
    -DPROBE_EXECUTOR=0 -DPROBE_BOOTSTRAP=1 "$script/fixture.m" -o "$app/Contents/MacOS/IsolationHost"
xcrun clang -fobjc-arc -mmacosx-version-min=15.0 -framework Foundation -framework Security \
    -DPROBE_EXECUTOR=0 "$script/fixture.m" -o "$app/Contents/MacOS/IsolationClient"
# Local ad hoc test signatures only. No identity discovery or development credentials.
client="$app/Contents/MacOS/IsolationClient"
codesign --force --sign - --identifier ca.pocotech.muskeg.isolationfixture.client "$client"
client_hash=$(codesign -d --verbose=4 "$client" 2>&1 | sed -n 's/^CDHash=//p')
[[ "$client_hash" =~ ^[a-f0-9]{40}$ ]]
printf 'cdhash H"%s"\n' "$client_hash" > "$service/Contents/Resources/fixture-client-requirement.txt"
if [[ -n "$fixture_codex" ]]; then
    inherited="$root/inherit.plist"
    printf '%s\n' '<?xml version="1.0" encoding="UTF-8"?>' '<plist version="1.0"><dict>' \
        '<key>com.apple.security.app-sandbox</key><true/>' '<key>com.apple.security.inherit</key><true/>' \
        '</dict></plist>' > "$inherited"
    cp "$fixture_codex" "$service/Contents/MacOS/FixtureCodex"
    cmp -s "$fixture_codex" "$service/Contents/MacOS/FixtureCodex"
    codesign --force --sign - --entitlements "$inherited" "$service/Contents/MacOS/FixtureCodex"
    codesign --verify --strict "$service/Contents/MacOS/FixtureCodex"
fi
codesign --force --sign - --entitlements "$root/entitlements.plist" "$service"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
printf "%s\n" "Nested fixture verification passed"
test "$(codesign -d --verbose=4 "$client" 2>&1 | sed -n 's/^CDHash=//p')" = "$client_hash"
codesign -d --entitlements - --xml "$service" > "$root/actual-entitlements.plist"
python3 -c 'import plistlib,sys; assert plistlib.load(open(sys.argv[1],"rb")) == {"com.apple.security.app-sandbox": True}' "$root/actual-entitlements.plist"

if [[ -n "$fixture_codex" ]]; then
    printf '%s\n' 'Authenticated XPC test app and inherited Codex helper verified'
    exit 0
fi

launch_status=0
open -n -W "$app" --args "$receipt" "$root/outside" || launch_status=$?
/usr/bin/log show --last 1m --style compact \
    --predicate 'process == "IsolationExecutor" AND eventMessage CONTAINS "IsolationFixture:"' 2>/dev/null \
    | grep -oE 'IsolationFixture: host requirement (unavailable|resolved)' \
    > "$(dirname "$receipt")/xpc-peer-events.txt" || true
direct_status=0
mkdir "$root/direct-outside"
printf '%s' workspace-fixture > "$root/direct-outside/read"
test "$(cat "$root/direct-outside/read")" = workspace-fixture
direct="$root/Isolation Worker Fixture.app"
mkdir -p "$direct/Contents/MacOS"
plist "$direct/Contents/Info.plist" ca.pocotech.muskeg.isolationfixture.direct IsolationDirect APPL
xcrun clang -fobjc-arc -mmacosx-version-min=15.0 -framework Foundation -framework Security \
    -DPROBE_EXECUTOR=1 -DPROBE_DIRECT=1 "$script/fixture.m" -o "$direct/Contents/MacOS/IsolationDirect"
codesign --force --sign - --entitlements "$root/entitlements.plist" "$direct"
codesign --verify --strict "$direct"
"$direct/Contents/MacOS/IsolationDirect" "$root/direct-outside/read" "$root/direct-outside/write" > "$(dirname "$receipt")/native-worker.json" || direct_status=$?
test ! -e "$root/direct-outside/write"
if [[ "$launch_status" != 0 || "$direct_status" != 0 ]]; then exit 1; fi
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(json.dumps(d["cases"],sort_keys=True)); sys.exit(any(v!="pass" for v in d["cases"].values()))' "$receipt"
