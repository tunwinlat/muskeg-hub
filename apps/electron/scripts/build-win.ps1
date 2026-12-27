# Build script for Windows NSIS installer
# Usage: powershell -ExecutionPolicy Bypass -File scripts/build-win.ps1

param(
    [switch]$IncludeSyntheticBroker,
    [switch]$IncludeSyntheticSettings,
    [switch]$StageExcludedNativeSettingsFixtures
)

$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$ElectronDir = Split-Path -Parent $ScriptDir
$RootDir = Split-Path -Parent (Split-Path -Parent $ElectronDir)
$settingsHostRelative = 'packages/shared/src/agent/backend/native/setup-host.ts'
if ($IncludeSyntheticSettings) {
    if (-not $IncludeSyntheticBroker -or $env:GITHUB_ACTIONS -ne 'true' -or $RootDir -ne $env:GITHUB_WORKSPACE) {
        throw 'Build synthetic Settings only in the disposable Windows Actions checkout with broker QA enabled.'
    }
    if (git -C $RootDir status --porcelain -- $settingsHostRelative) {
        throw 'Synthetic Settings requires the pristine production setup-host module.'
    }
}
if ($StageExcludedNativeSettingsFixtures -and $IncludeSyntheticBroker) {
    throw 'Staged exclusion markers apply to the ordinary package only.'
}

# Configuration
$BunVersion = "bun-v1.3.9"  # Pinned version for reproducible builds

Write-Host "=== Building Muskeg Hub Windows Installer using electron-builder ===" -ForegroundColor Cyan

# Debug: System information
Write-Host ""
Write-Host "=== Debug: System Information ===" -ForegroundColor Magenta
Write-Host "OS: $([System.Environment]::OSVersion.VersionString)"
Write-Host "PowerShell: $($PSVersionTable.PSVersion)"
Write-Host "Hostname: $env:COMPUTERNAME"
Write-Host "User: $env:USERNAME"
Write-Host "Temp: $env:TEMP"
Write-Host "Working Dir: $(Get-Location)"

# Debug: Check Windows Defender status
Write-Host ""
Write-Host "=== Debug: Windows Defender Status ===" -ForegroundColor Magenta
try {
    $defenderStatus = Get-MpComputerStatus -ErrorAction SilentlyContinue
    if ($defenderStatus) {
        Write-Host "Real-time Protection: $($defenderStatus.RealTimeProtectionEnabled)"
        Write-Host "Antivirus Enabled: $($defenderStatus.AntivirusEnabled)"
        Write-Host "On Access Protection: $($defenderStatus.OnAccessProtectionEnabled)"
        Write-Host "IO AV Protection: $($defenderStatus.IoavProtectionEnabled)"
    } else {
        Write-Host "Could not get Defender status"
    }
} catch {
    Write-Host "Defender status check failed: $_"
}

# Debug: List exclusions
Write-Host ""
Write-Host "=== Debug: Defender Exclusions ===" -ForegroundColor Magenta
try {
    $prefs = Get-MpPreference -ErrorAction SilentlyContinue
    if ($prefs.ExclusionPath) {
        Write-Host "Path Exclusions: $($prefs.ExclusionPath -join ', ')"
    }
    if ($prefs.ExclusionProcess) {
        Write-Host "Process Exclusions: $($prefs.ExclusionProcess -join ', ')"
    }
} catch {
    Write-Host "Could not get exclusions: $_"
}
Write-Host ""

# 0. Kill any lingering processes that might lock files
Write-Host "Killing any lingering node/npm processes..."
$processesToKill = @('node', 'npm', 'electron', 'electron-builder')
foreach ($procName in $processesToKill) {
    Get-Process -Name $procName -ErrorAction SilentlyContinue | ForEach-Object {
        Write-Host "  Killing $($_.ProcessName) (PID: $($_.Id))..." -ForegroundColor Yellow
        Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
    }
}
# Give processes time to fully terminate
Start-Sleep -Seconds 2

# 1. Clean previous build artifacts (with retry for locked files)
Write-Host "Cleaning previous builds..."
$foldersToClean = @(
    "$ElectronDir\vendor",
    "$ElectronDir\node_modules\@anthropic-ai",
    "$ElectronDir\packages",
    "$ElectronDir\release"
)
foreach ($folder in $foldersToClean) {
    if (Test-Path $folder) {
        $retries = 3
        for ($i = 1; $i -le $retries; $i++) {
            try {
                Remove-Item -Recurse -Force $folder -ErrorAction Stop
                break
            } catch {
                if ($i -eq $retries) { throw }
                Write-Host "  Retrying cleanup of $folder (attempt $i)..." -ForegroundColor Yellow
                Start-Sleep -Seconds 2
            }
        }
    }
}

# Fail native QA builds before the Electron and NSIS build stages.
if ($StageExcludedNativeSettingsFixtures) {
    $vendor = New-Item -ItemType Directory -Force "$ElectronDir\vendor\native-agent"
    foreach ($name in @('muskeg-native-broker.exe', 'settings-provider-1.0.0.exe', 'settings-provider-2.0.0.exe')) {
        Set-Content -LiteralPath (Join-Path $vendor.FullName $name) -Value 'excluded synthetic marker'
    }
}
$builderArgs = @("--win", "--x64", "--publish", "never")
if ($IncludeSyntheticBroker) {
    $BrokerExe = "$ElectronDir\vendor\native-agent\muskeg-native-broker.exe"
    $compile = @{
        Source = "$RootDir\packages\shared\src\agent\backend\native\windows\broker.cpp"
        Output = $BrokerExe
        Libraries = @("userenv.lib", "advapi32.lib", "shell32.lib", "ole32.lib", "uuid.lib")
    }
    & "$ScriptDir\compile-win-x64.ps1" @compile
    $qaBuilder = if ($IncludeSyntheticSettings) { 'windows-settings-builder.cjs' } else { 'windows-broker-builder.cjs' }
    $builderArgs += @("--config", "scripts/$qaBuilder")
}
if ($IncludeSyntheticSettings) {
    $fixtureSource = "$RootDir\scripts\release\verify\windows-native-settings-provider.cpp"
    foreach ($version in @('1.0.0', '2.0.0')) {
        $generated = "$ElectronDir\vendor\native-agent\settings-provider-$version.cpp"
        try {
            ('#define FIXTURE_VERSION "{0}"' -f $version) + "`n" + (Get-Content -Raw -LiteralPath $fixtureSource) |
                Set-Content -LiteralPath $generated
            # MSVC's developer shell mutates PATH. Repeated in-process
            # initialization can make the subsequent cmd/npx launch fail.
            pwsh -NoProfile -File "$ScriptDir\compile-win-x64.ps1" -Source $generated `
                -Output "$ElectronDir\vendor\native-agent\settings-provider-$version.exe"
            if ($LASTEXITCODE -ne 0) { throw "Failed to build synthetic provider $version." }
        } finally {
            Remove-Item -LiteralPath $generated -Force -ErrorAction SilentlyContinue
        }
    }
}

# 2. Install dependencies
Write-Host "Installing dependencies..."
Push-Location $RootDir
try {
    bun install --frozen-lockfile
    if ($LASTEXITCODE -ne 0) { throw "bun install --frozen-lockfile failed" }
} finally {
    Pop-Location
}

# 3. Download Bun binary for Windows
# Use baseline build - works on all x64 CPUs (no AVX2 requirement)
Write-Host "Downloading Bun $BunVersion for Windows x64 (baseline)..."
New-Item -ItemType Directory -Force -Path "$ElectronDir\vendor\bun" | Out-Null

$BunDownload = "bun-windows-x64-baseline"
$TempDir = Join-Path $env:TEMP "bun-download-$(Get-Random)"
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null

try {
    # Download binary and checksums
    $ZipUrl = "https://github.com/oven-sh/bun/releases/download/$BunVersion/$BunDownload.zip"
    $ChecksumUrl = "https://github.com/oven-sh/bun/releases/download/$BunVersion/SHASUMS256.txt"

    Write-Host "Downloading from $ZipUrl..."
    Invoke-WebRequest -Uri $ZipUrl -OutFile "$TempDir\$BunDownload.zip"
    Invoke-WebRequest -Uri $ChecksumUrl -OutFile "$TempDir\SHASUMS256.txt"

    # Verify checksum
    Write-Host "Verifying checksum..."
    $ExpectedHash = (Get-Content "$TempDir\SHASUMS256.txt" | Select-String "$BunDownload.zip").ToString().Split(" ")[0]
    $ActualHash = (Get-FileHash "$TempDir\$BunDownload.zip" -Algorithm SHA256).Hash.ToLower()

    if ($ActualHash -ne $ExpectedHash) {
        throw "Checksum verification failed! Expected: $ExpectedHash, Got: $ActualHash"
    }
    Write-Host "Checksum verified successfully" -ForegroundColor Green

    # Extract and install using robocopy for better file handle management
    Write-Host "Extracting Bun..."
    Expand-Archive -Path "$TempDir\$BunDownload.zip" -DestinationPath $TempDir -Force

    # Unblock in temp first (before copy)
    Unblock-File -Path "$TempDir\$BunDownload\bun.exe" -ErrorAction SilentlyContinue

    # Use robocopy with retries - handles transient file locks better than Copy-Item
    # /R:5 = 5 retries, /W:3 = 3 second wait between retries, /NP = no progress, /NFL /NDL = quiet
    Write-Host "Copying bun.exe with robocopy..."
    $robocopyResult = robocopy "$TempDir\$BunDownload" "$ElectronDir\vendor\bun" "bun.exe" /R:5 /W:3 /NP /NFL /NDL
    # Robocopy exit codes: 0-7 are success, 8+ are errors
    if ($LASTEXITCODE -ge 8) {
        throw "robocopy failed with exit code $LASTEXITCODE"
    }

    $BunExePath = "$ElectronDir\vendor\bun\bun.exe"
    Write-Host "Bun extracted to: $BunExePath" -ForegroundColor Green

    # Give Windows time to release any file handles from the copy
    Write-Host "Waiting for file handles to release..."
    Start-Sleep -Seconds 3
} finally {
    Remove-Item -Recurse -Force $TempDir -ErrorAction SilentlyContinue
}

# 4. Copy SDK from root node_modules (monorepo hoisting).
# Since SDK 0.2.113: thin core + per-platform binary package.
# See apps/electron/scripts/build-dmg.sh for the full rationale.
$SdkSource = "$RootDir\node_modules\@anthropic-ai\claude-agent-sdk"
if (-not (Test-Path $SdkSource)) {
    Write-Host "ERROR: SDK core not found at $SdkSource" -ForegroundColor Red
    Write-Host "Run 'bun install' from the repository root first."
    exit 1
}
Write-Host "Copying SDK core..."
New-Item -ItemType Directory -Force -Path "$ElectronDir\node_modules\@anthropic-ai" | Out-Null
Remove-Item -Recurse -Force "$ElectronDir\node_modules\@anthropic-ai\claude-agent-sdk" -ErrorAction SilentlyContinue
Copy-Item -Recurse -Force $SdkSource "$ElectronDir\node_modules\@anthropic-ai\"

# 4a. Resolve the target arch's binary package (cross-fetch from npm if absent).
# Target arch is hard-coded x64 — Windows arm64 is not currently shipped.
$SdkBinPkg = "claude-agent-sdk-win32-x64"
$SdkBinSource = "$RootDir\node_modules\@anthropic-ai\$SdkBinPkg"
if (-not (Test-Path $SdkBinSource)) {
    Write-Host "Cross-arch build: $SdkBinPkg not in node_modules — fetching from npm..."
    $SdkVersion = (node -p "require('$RootDir/package.json'.replace(/\\/g, '/')).dependencies['@anthropic-ai/claude-agent-sdk']").Trim('"')
    $PkgTmp = New-Item -ItemType Directory -Path ([System.IO.Path]::Combine($env:TEMP, [System.Guid]::NewGuid().ToString()))
    try {
        Push-Location $PkgTmp
        npm pack "@anthropic-ai/$SdkBinPkg@$SdkVersion" | Out-Null
        $Tarball = Get-ChildItem -Filter "anthropic-ai-*.tgz" | Select-Object -First 1
        tar -xzf $Tarball.Name
        Pop-Location
        New-Item -ItemType Directory -Force -Path $SdkBinSource | Out-Null
        Copy-Item -Recurse -Force "$PkgTmp\package\*" $SdkBinSource
    } finally {
        Remove-Item -Recurse -Force $PkgTmp -ErrorAction SilentlyContinue
    }
}

if (-not (Test-Path $SdkBinSource)) {
    Write-Host "ERROR: SDK native binary package ($SdkBinPkg) not found at $SdkBinSource" -ForegroundColor Red
    exit 1
}

Write-Host "Staging SDK native binary as claude-agent-sdk-binary alias..."
$AliasDest = "$ElectronDir\node_modules\@anthropic-ai\claude-agent-sdk-binary"
Remove-Item -Recurse -Force $AliasDest -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $AliasDest | Out-Null
Copy-Item -Recurse -Force "$SdkBinSource\*" $AliasDest

$BinPath = "$AliasDest\claude.exe"
if (-not (Test-Path $BinPath)) {
    Write-Host "ERROR: Native binary not found at $BinPath" -ForegroundColor Red
    exit 1
}
$BinSize = (Get-Item $BinPath).Length
if ($BinSize -lt 50000000) {
    Write-Host "ERROR: claude.exe is only $BinSize bytes (expected ~210 MB)" -ForegroundColor Red
    exit 1
}
Write-Host "  Native binary: $([math]::Round($BinSize / 1MB)) MB"

# electron-builder can skip missing extraResources. Check the lockfile-pinned input first.
$CodexSource = "$RootDir\node_modules\@openai\codex-win32-x64"
$CodexVendor = "$CodexSource\vendor\x86_64-pc-windows-msvc"
foreach ($f in @("$CodexSource\package.json", "$CodexVendor\codex-package.json", "$CodexVendor\bin\codex.exe")) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) {
        throw "Missing Windows x64 Codex runtime file $f. Run bun install --frozen-lockfile with optional dependencies on Windows x64."
    }
}

# 5. Copy ripgrep (sourced from @vscode/ripgrep since 0.2.113).
$RgSource = "$RootDir\node_modules\@vscode\ripgrep"
if (-not (Test-Path $RgSource) -or -not (Test-Path "$RgSource\bin\rg.exe")) {
    Write-Host "ERROR: @vscode/ripgrep not installed or postinstall did not run" -ForegroundColor Red
    Write-Host "Run 'bun install' and 'bun pm trust @vscode/ripgrep'."
    exit 1
}
Write-Host "Copying @vscode/ripgrep..."
New-Item -ItemType Directory -Force -Path "$ElectronDir\node_modules\@vscode" | Out-Null
Remove-Item -Recurse -Force "$ElectronDir\node_modules\@vscode\ripgrep" -ErrorAction SilentlyContinue
Copy-Item -Recurse -Force $RgSource "$ElectronDir\node_modules\@vscode\"

# 6. Copy network interceptor sources (for Pi subprocess; Claude no longer
#    uses --preload — Phase 2 will move that to SDK hooks or a local proxy).
$InterceptorSource = "$RootDir\packages\shared\src\unified-network-interceptor.ts"
if (-not (Test-Path $InterceptorSource)) {
    Write-Host "ERROR: Interceptor not found at $InterceptorSource" -ForegroundColor Red
    exit 1
}
Write-Host "Copying interceptor (for Pi subprocess)..."
New-Item -ItemType Directory -Force -Path "$ElectronDir\packages\shared\src" | Out-Null
Copy-Item $InterceptorSource "$ElectronDir\packages\shared\src\"
foreach ($dep in @("interceptor-common.ts", "feature-flags.ts", "interceptor-request-utils.ts")) {
    $depPath = "$RootDir\packages\shared\src\$dep"
    if (Test-Path $depPath) {
        Copy-Item $depPath "$ElectronDir\packages\shared\src\"
    }
}

# 6. Build Electron app: the same `bun run electron:build` as build-linux.sh (and upstream's Windows
#    CI path, scripts/build/common.ts). It builds main (scripts/electron-build-main.ts, with the
#    Pi agent server, interceptor.cjs, the WhatsApp worker, the Crafty host and the Codex MCP
#    bridge), preload, renderer, resources and assets. Build-time env vars inlined into main.cjs
#    are listed in docs/releasing.md ("Build environment").
Write-Host "Building Electron app..."
$setupHost = Join-Path $RootDir $settingsHostRelative
$originalSetupHost = $null
Push-Location $RootDir
try {
    if ($IncludeSyntheticSettings) {
        $originalSetupHost = [IO.File]::ReadAllBytes($setupHost)
        $overlay = Get-Content -Raw -LiteralPath "$RootDir\scripts\release\verify\windows-native-settings-host.ts.fixture"
        $firstHash = (Get-FileHash -LiteralPath "$ElectronDir\vendor\native-agent\settings-provider-1.0.0.exe").Hash.ToLowerInvariant()
        $secondHash = (Get-FileHash -LiteralPath "$ElectronDir\vendor\native-agent\settings-provider-2.0.0.exe").Hash.ToLowerInvariant()
        $overlay = $overlay.Replace('@FIXTURE_SHA_1@', $firstHash).Replace('@FIXTURE_SHA_2@', $secondHash)
        [IO.File]::WriteAllText($setupHost, $overlay)
    } elseif (Test-Path -LiteralPath $setupHost) {
        if (Select-String -LiteralPath $setupHost -SimpleMatch 'CRAFT_WINDOWS_NATIVE_SETTINGS_QA' -Quiet) {
            throw 'Ordinary packaging requires the production native setup host module.'
        }
    }
    bun run electron:build
    if ($LASTEXITCODE -ne 0) { throw "Electron app build failed (bun run electron:build)" }
    if (-not (Test-Path "$ElectronDir\dist\renderer\index.html")) {
        throw "Renderer build verification failed: index.html not found"
    }
} finally {
    if ($null -ne $originalSetupHost) {
        [IO.File]::WriteAllBytes($setupHost, $originalSetupHost)
    }
    Pop-Location
}

# 6a. Stage the Pi agent server (subprocess for Pi SDK sessions). electron:build bundles it into
#     packages\pi-agent-server\dist; electron-builder ships it from resources\pi-agent-server
#     (`files` in electron-builder.yml), where the packaged app looks for it. Keep the file list in
#     sync with BUNDLE_FILES in packages/pi-agent-server/build.ts.
$PiSource = "$RootDir\packages\pi-agent-server\dist"
$PiDest = "$ElectronDir\resources\pi-agent-server"
# Only these three files are copied (the build emits nothing else: no chunks, no sourcemaps).
$PiFiles = @("index.js", "image-resize-worker.js", "photon_rs_bg.wasm")
foreach ($f in $PiFiles) {
    if (-not (Test-Path "$PiSource\$f")) {
        throw "Pi agent server bundle file $f not found in $PiSource"
    }
}
Write-Host "Staging Pi agent server..."
if (Test-Path $PiDest) { Remove-Item -Recurse -Force $PiDest }
New-Item -ItemType Directory -Force -Path $PiDest | Out-Null
foreach ($f in $PiFiles) {
    Copy-Item -Force "$PiSource\$f" $PiDest
}

# 7. Package with electron-builder
Write-Host "Packaging app with electron-builder..."

# Debug: Show bun.exe file info
Write-Host ""
Write-Host "=== Debug: bun.exe File Info ===" -ForegroundColor Magenta
$BunExe = "$ElectronDir\vendor\bun\bun.exe"
if (Test-Path $BunExe) {
    $fileInfo = Get-Item $BunExe
    Write-Host "Path: $($fileInfo.FullName)"
    Write-Host "Size: $([math]::Round($fileInfo.Length / 1MB, 2)) MB"
    Write-Host "Created: $($fileInfo.CreationTime)"
    Write-Host "Modified: $($fileInfo.LastWriteTime)"
    Write-Host "Attributes: $($fileInfo.Attributes)"

    # Check Zone.Identifier (Mark of the Web)
    $zoneFile = "$BunExe`:Zone.Identifier"
    if (Test-Path $zoneFile -ErrorAction SilentlyContinue) {
        Write-Host "Zone.Identifier: EXISTS (file may be blocked)" -ForegroundColor Yellow
    } else {
        Write-Host "Zone.Identifier: None (file is unblocked)"
    }

    # Check file hash
    $hash = (Get-FileHash $BunExe -Algorithm SHA256).Hash
    Write-Host "SHA256: $hash"
} else {
    Write-Host "ERROR: bun.exe not found at $BunExe" -ForegroundColor Red
}

# Debug: List vendor directory contents
Write-Host ""
Write-Host "=== Debug: vendor/bun Directory ===" -ForegroundColor Magenta
Get-ChildItem "$ElectronDir\vendor\bun" -ErrorAction SilentlyContinue | ForEach-Object {
    Write-Host "  $($_.Name) - $($_.Length) bytes"
}

# Debug: Check for processes that might have files open
Write-Host ""
Write-Host "=== Debug: Potentially Relevant Processes ===" -ForegroundColor Magenta
$relevantProcesses = Get-Process | Where-Object {
    $_.ProcessName -match 'node|npm|bun|electron|defender|antimalware|mpcmdrun'
} | Select-Object ProcessName, Id, CPU, WorkingSet64
if ($relevantProcesses) {
    $relevantProcesses | ForEach-Object {
        Write-Host "  $($_.ProcessName) (PID: $($_.Id)) - Memory: $([math]::Round($_.WorkingSet64 / 1MB, 1)) MB"
    }
} else {
    Write-Host "  No relevant processes found"
}
Write-Host ""

# NOTE: bun.exe is packaged once, through the top-level `files`, into resources\app\vendor\bun (as
# on Linux and macOS). The `!vendor/bun/**/*` in win.files keeps a second matcher from copying it
# to the same place at the same time (EBUSY); see electron-builder.yml.

# Verify bun.exe is accessible (not locked by another process)
Write-Host "  Verifying $BunExe is accessible..."
$retryCount = 0
$maxRetries = 6
while ($retryCount -lt $maxRetries) {
    try {
        # Try to open the file exclusively to verify no other process has it locked
        $stream = [System.IO.File]::Open($BunExe, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
        $stream.Close()
        $stream.Dispose()
        Write-Host "  File is accessible" -ForegroundColor Green
        break
    } catch {
        $retryCount++
        if ($retryCount -ge $maxRetries) {
            Write-Host "  WARNING: File may be locked after $maxRetries attempts, proceeding anyway..." -ForegroundColor Yellow
        } else {
            Write-Host "  File locked, waiting 5 seconds (attempt $retryCount/$maxRetries)..." -ForegroundColor Yellow
            Start-Sleep -Seconds 5
        }
    }
}

# Force garbage collection to release any managed file handles
[System.GC]::Collect()
[System.GC]::WaitForPendingFinalizers()

# Run electron-builder with retry logic for EBUSY errors
Push-Location $ElectronDir
$maxBuilderRetries = 3
$builderRetry = 0
$builderSuccess = $false

while (-not $builderSuccess -and $builderRetry -lt $maxBuilderRetries) {
    $builderRetry++
    Write-Host "  electron-builder attempt $builderRetry of $maxBuilderRetries..." -ForegroundColor Cyan

    # Clean release directory before each attempt to avoid stale files
    if (Test-Path "$ElectronDir\release") {
        Write-Host "  Cleaning release directory before attempt..."
        Remove-Item -Recurse -Force "$ElectronDir\release" -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
    }

    # --publish never: builds never touch GitHub. The release workflow creates the release and
    # uploads the files printed at the end of this script (docs/releasing.md).
    npx electron-builder @builderArgs 2>&1 | Tee-Object -Variable builderOutput

    if ($LASTEXITCODE -eq 0) {
        $builderSuccess = $true
        Write-Host "  electron-builder succeeded on attempt $builderRetry" -ForegroundColor Green
    } else {
        Write-Host "  electron-builder failed with exit code $LASTEXITCODE" -ForegroundColor Yellow

        if ($builderRetry -lt $maxBuilderRetries) {
            Write-Host "  Waiting 10 seconds before retry..." -ForegroundColor Yellow

            # Kill any processes that might be holding file locks
            Get-Process -Name 'node', 'npm' -ErrorAction SilentlyContinue | ForEach-Object {
                Write-Host "    Killing $($_.ProcessName) (PID: $($_.Id))..." -ForegroundColor Yellow
                Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
            }

            Start-Sleep -Seconds 10
        }
    }
}

Pop-Location

if (-not $builderSuccess) {
    throw "electron-builder failed after $maxBuilderRetries attempts"
}

# 8. Verify the installer and its update metadata were built.
# Names are fixed by electron-builder.yml (win.artifactName) and must not change between releases:
# latest.yml references the installer and blockmap by name.
$ReleaseDir = "$ElectronDir\release"
$InstallerName = if ($IncludeSyntheticSettings) { 'Muskeg-Hub-Settings-QA-x64.exe' } else { 'Muskeg-Hub-x64.exe' }
$InstallerFile = "$ReleaseDir\$InstallerName"
$BlockmapFile = "$ReleaseDir\$InstallerName.blockmap"
$LatestYml = "$ReleaseDir\latest.yml"
$AppUpdateYml = "$ReleaseDir\win-unpacked\resources\app-update.yml"

foreach ($f in @($InstallerFile, $BlockmapFile, $LatestYml, $AppUpdateYml)) {
    if (-not (Test-Path $f)) {
        Write-Host "ERROR: Expected build output not found at $f" -ForegroundColor Red
        Write-Host "Contents of release directory:"
        Get-ChildItem $ReleaseDir
        exit 1
    }
}
if (-not (Select-String -Path $LatestYml -Pattern "^path: $([regex]::Escape($InstallerName))$" -Quiet)) {
    Write-Host "ERROR: latest.yml does not reference $InstallerName" -ForegroundColor Red
    Get-Content $LatestYml
    exit 1
}
$PackagedBroker = "$ReleaseDir\win-unpacked\resources\native-agent\muskeg-native-broker.exe"
if ((Test-Path -LiteralPath $PackagedBroker -PathType Leaf) -ne $IncludeSyntheticBroker.IsPresent) {
    throw "Unpacked broker presence does not match the QA opt-in."
}
$BrokerInAppFiles = "$ReleaseDir\win-unpacked\resources\app\vendor\native-agent\muskeg-native-broker.exe"
if (Test-Path -LiteralPath $BrokerInAppFiles) {
    throw "The synthetic broker leaked into the app file set."
}
foreach ($version in @('1.0.0', '2.0.0')) {
    $fixture = "$ReleaseDir\win-unpacked\resources\native-agent\settings-provider-$version.exe"
    $fixtureInAppFiles = "$ReleaseDir\win-unpacked\resources\app\vendor\native-agent\settings-provider-$version.exe"
    if ((Test-Path -LiteralPath $fixture -PathType Leaf) -ne $IncludeSyntheticSettings.IsPresent -or
        (Test-Path -LiteralPath $fixtureInAppFiles)) {
        throw "Packaged provider $version presence does not match the Settings QA opt-in."
    }
    if ($IncludeSyntheticSettings) {
        $source = "$ElectronDir\vendor\native-agent\settings-provider-$version.exe"
        if ((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $fixture).Hash) {
            throw "Packaged provider $version differs from the prepackage input."
        }
    }
}
$InstallerPath = Get-Item $InstallerFile

# 8a. No Sentry DSN may be baked into the packaged app (a local .env overrides the shell).
#     Set MUSKEG_ALLOW_SENTRY=1 to allow one on purpose. See scripts/check-bundle-telemetry.ts.
Write-Host "Checking the packaged app for a baked-in Sentry DSN..."
Push-Location $RootDir
bun run scripts/check-bundle-telemetry.ts "$ElectronDir\release\win-unpacked\resources\app\dist"
$telemetryExit = $LASTEXITCODE
Pop-Location
if ($telemetryExit -ne 0) {
    Write-Host "ERROR: Sentry DSN check failed (see above)" -ForegroundColor Red
    exit 1
}

Write-Host ""
Write-Host "=== Build Complete ===" -ForegroundColor Green
Write-Host "Installer: $($InstallerPath.FullName)"
Write-Host "Size: $([math]::Round($InstallerPath.Length / 1MB, 2)) MB"
Write-Host ""
Write-Host "Packaged update feed ($AppUpdateYml):"
Get-Content $AppUpdateYml | ForEach-Object { Write-Host "  $_" }
Write-Host ""
if ($IncludeSyntheticSettings) {
    Write-Host "Disposable Settings QA package files:" -ForegroundColor Cyan
} else {
    Write-Host "Files to attach to the GitHub release (docs/releasing.md):" -ForegroundColor Cyan
}
Write-Host "  $InstallerFile"
Write-Host "  $BlockmapFile"
Write-Host "  $LatestYml"
