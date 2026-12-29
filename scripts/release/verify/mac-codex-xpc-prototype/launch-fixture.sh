#!/usr/bin/env bash
set -euo pipefail
test "$(uname -s)" = Darwin
root=${1:?private empty scratch directory}
receipt=${2:?receipt path}
umask 077
mkdir "$root/outside"
app="$root/Workspace Isolation Fixture.app"
service="$app/Contents/XPCServices/IsolationExecutor.xpc"
mkdir -p "$app/Contents/MacOS" "$service/Contents/MacOS"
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
    -DPROBE_EXECUTOR=0 "$script/fixture.m" -o "$app/Contents/MacOS/IsolationHost"
# Local ad hoc test signatures only. No identity discovery or development credentials.
codesign --force --sign - --entitlements "$root/entitlements.plist" "$service"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
codesign -d --entitlements - --xml "$service" > "$root/actual-entitlements.plist"
python3 -c 'import plistlib,sys; assert plistlib.load(open(sys.argv[1],"rb")) == {"com.apple.security.app-sandbox": True}' "$root/actual-entitlements.plist"

open -n -W "$app" --args "$receipt" "$root/outside"
python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(json.dumps(d["cases"],sort_keys=True)); sys.exit(any(v!="pass" for v in d["cases"].values()))' "$receipt"
