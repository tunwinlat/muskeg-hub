# Requires a clean Windows x64 runner or disposable Windows user account and Node.js 22+.
# This exercises the real per-user NSIS installer, which registers the application in HKCU.
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$EvidenceDir,
    [ValidateSet('ready', 'unavailable')][string]$Expected = 'ready',
    [switch]$VerifyBroker,
    [switch]$BrokerOnly,
    [ValidateSet('ordinary', 'synthetic')][string]$NativeSettings,
    [string]$ExpectedInstallerHash,
    [string]$ExpectedBrokerHash
)

$ErrorActionPreference = 'Stop'
if ($BrokerOnly -and -not $VerifyBroker) { throw "BrokerOnly requires VerifyBroker." }
if (-not $IsWindows) { throw 'This check requires Windows.' }
$existingInstall = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
    Where-Object DisplayName -EQ 'Muskeg Hub'
if ((Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue) -or
    $existingInstall -or (Test-Path (Join-Path $env:LOCALAPPDATA 'Programs\muskeg-hub'))) {
    throw 'Use a fresh runner or a disposable Windows user without an existing Muskeg Hub install.'
}

$Installer = (Resolve-Path -LiteralPath $Installer).Path
$installerHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $Installer).Hash
if ($NativeSettings -and (!$ExpectedInstallerHash -or $installerHash -ne $ExpectedInstallerHash)) {
    throw 'Installer digest does not match the build receipt.'
}
$EvidenceDir = (New-Item -ItemType Directory -Force -Path $EvidenceDir).FullName
# Program Files protects the disposable install root from replacement by the
# standard user. The broker test grants read/execute on the specific fixture path.
$installParent = if ($VerifyBroker) { [Environment]::GetFolderPath("ProgramFiles") } else { $EvidenceDir }
$root = Join-Path $installParent ("muskeg-smoke-" + [guid]::NewGuid().ToString("N"))
$installDir = Join-Path $root 'Installed Muskeg Hub'
$appName = if ($NativeSettings -eq 'synthetic') { 'Muskeg Hub Settings QA' } else { 'Muskeg Hub' }
$exe = Join-Path $installDir "$appName.exe"
$profile = Join-Path $root 'Electron Profile'
$cdpJs = Join-Path $PSScriptRoot 'cdp.mjs'
# Capture the first PATH match before isolating the installed app's environment.
if (-not $BrokerOnly) { $node = (Get-Command node -CommandType Application -TotalCount 1).Source }
$port = 9337
$restartPort = 9339

# NSIS requires /D to be last and unquoted, even with spaces in the path.
$setup = Start-Process -FilePath $Installer -ArgumentList "/S /D=$installDir" -PassThru
if (-not $setup.WaitForExit(300000)) {
    $setup.Kill($true)
    throw 'NSIS install timed out.'
}
if ($setup.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "NSIS did not install the executable to the requested path (exit $($setup.ExitCode))."
}
$broker = Join-Path $installDir 'resources\native-agent\muskeg-native-broker.exe'
if ($NativeSettings) {
    $buildReceipt = Get-Content -Raw -LiteralPath (Join-Path $EvidenceDir 'build.json') | ConvertFrom-Json
    $installedMain = Join-Path $installDir 'resources\app\dist\main.cjs'
    $installedMainHash = (Get-FileHash -LiteralPath $installedMain).Hash
    if ($installedMainHash -ne $buildReceipt.mainSha256) {
        throw 'Installed main bundle digest does not match the unpacked build.'
    }
    $hasOverlay = Select-String -LiteralPath $installedMain -SimpleMatch 'CRAFT_WINDOWS_NATIVE_SETTINGS_QA' -Quiet
    if ($hasOverlay -ne ($NativeSettings -eq 'synthetic')) {
        throw 'Installed main bundle has unexpected synthetic Settings wiring.'
    }
    $installedBrokerHash = if (Test-Path -LiteralPath $broker -PathType Leaf) {
        (Get-FileHash -Algorithm SHA256 -LiteralPath $broker).Hash
    } else { $null }
    if ($NativeSettings -eq 'synthetic' -and (!$ExpectedBrokerHash -or $installedBrokerHash -ne $ExpectedBrokerHash)) {
        throw 'Installed broker digest does not match the build receipt.'
    }
    if ($NativeSettings -eq 'ordinary' -and $installedBrokerHash) {
        throw 'Ordinary installer contains the synthetic broker.'
    }
    $fixtures = @{}
    foreach ($version in @('1.0.0', '2.0.0')) {
        $fixtureExe = Join-Path $installDir "resources\native-agent\settings-provider-$version.exe"
        if ($NativeSettings -eq 'synthetic') {
            $fixtures[$version] = (Get-FileHash -LiteralPath $fixtureExe).Hash
            if ($fixtures[$version] -ne $buildReceipt.fixtureSha256.$version) {
                throw "Installed synthetic provider $version differs from the unpacked build."
            }
        } elseif (Test-Path -LiteralPath $fixtureExe) {
            throw 'Ordinary installer contains a synthetic provider fixture.'
        }
    }
    @{
        installerSha256 = $installerHash
        mainSha256 = $installedMainHash
        installedBrokerSha256 = $installedBrokerHash
        fixtureSha256 = $fixtures
        flavor = $NativeSettings
    } | ConvertTo-Json | Set-Content (Join-Path $EvidenceDir 'installed-settings-package.json')
}
Write-Host "NSIS installed $exe"
Write-Host "Installed product version: $((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion)"
Get-FileHash -Algorithm SHA256 $Installer | Format-List | Out-String |
    Set-Content (Join-Path $EvidenceDir 'installer.log')

if ($BrokerOnly) {
    $broker = Join-Path $installDir "resources\native-agent\muskeg-native-broker.exe"
    & (Join-Path $PSScriptRoot "windows-broker-user.ps1") -Broker $broker -EvidenceDir $EvidenceDir
    return
}

# Isolate the app from account profiles, inherited runtime overrides and checkout tools.
Get-ChildItem Env: | Where-Object Name -Match '^(CRAFT_|MUSKEG_|CODEX_|OPENAI_|NODE_PATH$|ELECTRON_RUN_AS_NODE$)' |
    ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process') }
$env:HOME = Join-Path $root 'Home'
# Electron resolves Windows known folders during startup. Preserve the disposable
# user's USERPROFILE, APPDATA and LOCALAPPDATA, and isolate the app via its own paths.
$env:TEMP = Join-Path $root 'Temp'
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
$env:CRAFT_CONFIG_DIR = Join-Path $root 'App Config'
$env:MUSKEG_DISABLE_UPDATES = '1'
$env:CRAFT_IS_PACKAGED = 'false' # Enable file logging as in the Windows release-path check.
$env:ELECTRON_ENABLE_LOGGING = '1'
$env:ELECTRON_LOG_FILE = Join-Path $EvidenceDir 'chromium.log'
$env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
New-Item -ItemType Directory -Force -Path $env:HOME, $env:TEMP, $profile | Out-Null
if ($NativeSettings) {
    # Set the same runtime flag on both packages. Only the explicitly compiled
    # QA package understands it, even when disposable control data is present.
    $env:CRAFT_WINDOWS_NATIVE_SETTINGS_QA = '1'
    $env:CRAFT_RPC_HOST = '127.0.0.1'
    $env:CRAFT_RPC_PORT = '9338'
    $fixtureToken = [guid]::NewGuid().ToString('N')
    $workspace = @{
        id = 'settings-fixture'
        slug = 'settings-fixture'
        name = 'Settings Fixture'
        rootPath = Join-Path $env:CRAFT_CONFIG_DIR 'workspaces\settings-fixture'
        createdAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    New-Item -ItemType Directory -Force -Path $workspace.rootPath | Out-Null
    $controlDir = New-Item -ItemType Directory -Path (Join-Path $env:CRAFT_CONFIG_DIR 'windows-native-settings-qa')
    foreach ($provider in @('antigravity', 'muse')) {
        @{ version = '1.0.0'; payload = 'valid'; login = 'hold' } | ConvertTo-Json |
            Set-Content -LiteralPath (Join-Path $controlDir.FullName "$provider.json")
    }
    $workspace | ConvertTo-Json | Set-Content (Join-Path $workspace.rootPath 'config.json')
    @{
        workspaces = @($workspace)
        activeWorkspaceId = $workspace.id
        llmConnections = @()
        serverConfig = @{ enabled = $true; port = 9338; token = $fixtureToken }
    } | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $env:CRAFT_CONFIG_DIR 'config.json')
    foreach ($candidatePort in @($port, 9338, $restartPort)) {
        $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $candidatePort)
        try { $listener.Start() } finally { $listener.Stop() }
    }
}

$app = Start-Process -FilePath $exe -WorkingDirectory $installDir -PassThru `
    -ArgumentList "--remote-debugging-port=$port --user-data-dir=`"$profile`" --enable-logging=file" `
    -RedirectStandardOutput (Join-Path $EvidenceDir 'app.out.log') `
    -RedirectStandardError (Join-Path $EvidenceDir 'app.err.log')
$settingsError = $null
try {
    & $node $cdpJs $port wait-ready 120
    if ($LASTEXITCODE -ne 0) {
        $app.Refresh()
        $state = if ($app.HasExited) { "exited with code $($app.ExitCode)" } else { 'still running' }
        Write-Host "Electron PID $($app.Id) is $state."
        Get-Process -Name $appName -ErrorAction SilentlyContinue |
            Select-Object Id, MainWindowTitle, Responding | Format-Table | Out-String |
            Set-Content (Join-Path $EvidenceDir 'app-processes.log')
        if (-not $app.HasExited -and $app.MainWindowHandle -ne [IntPtr]::Zero) {
            try {
                Add-Type -AssemblyName UIAutomationClient
                Add-Type -AssemblyName UIAutomationTypes
                $window = [System.Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
                $window.FindAll([System.Windows.Automation.TreeScope]::Descendants,
                    [System.Windows.Automation.Condition]::TrueCondition) |
                    ForEach-Object { $_.Current.Name } |
                    Set-Content (Join-Path $EvidenceDir 'startup-dialog.log')
            } catch {
                Write-Warning "Could not read the startup window: $($_.Exception.Message)"
            }
        }
        throw 'Installed app did not become ready.'
    }
    if ($NativeSettings) {
        & $node $cdpJs $port native-settings $NativeSettings (Join-Path $env:CRAFT_CONFIG_DIR 'config.json') `
            (Join-Path $EvidenceDir 'installed-settings-package.json') |
            Tee-Object -FilePath (Join-Path $EvidenceDir 'installed-settings.log')
        if ($LASTEXITCODE -ne 0) { throw 'Installed native provider Settings check failed.' }
        if ($NativeSettings -eq 'synthetic') {
            $firstPid = $app.Id
            if ($app.HasExited) { throw 'Initial Settings app exited before the restart test.' }
            $app.Kill($true)
            if (-not $app.WaitForExit(30000)) { throw 'Initial Settings app did not exit.' }
            $app = Start-Process -FilePath $exe -WorkingDirectory $installDir -PassThru `
                -ArgumentList "--remote-debugging-port=$restartPort --user-data-dir=`"$profile`" --enable-logging=file" `
                -RedirectStandardOutput (Join-Path $EvidenceDir 'app-restart.out.log') `
                -RedirectStandardError (Join-Path $EvidenceDir 'app-restart.err.log')
            if ($app.Id -eq $firstPid) { throw 'Restart did not produce a distinct app process.' }
            & $node $cdpJs $restartPort wait-ready 120
            if ($LASTEXITCODE -ne 0 -or $app.HasExited) { throw 'Restarted Settings app did not become ready.' }
            & $node $cdpJs $restartPort native-settings-after-restart (Join-Path $env:CRAFT_CONFIG_DIR 'config.json') |
                Tee-Object -FilePath (Join-Path $EvidenceDir 'installed-settings-restart.log')
            if ($LASTEXITCODE -ne 0) { throw 'Installed Settings persistence check failed.' }
        }
    } else {
        & $node $cdpJs $port codex-runtime $Expected | Tee-Object -FilePath (Join-Path $EvidenceDir 'codex-runtime.log')
        if ($LASTEXITCODE -ne 0) { throw 'Installed Native Codex account check failed.' }
    }
} catch {
    if ($NativeSettings -ne 'synthetic') { throw }
    $settingsError = $_
} finally {
    if (-not $app.HasExited) {
        $app.Kill($true)
        $null = $app.WaitForExit(30000)
    }
    $mainLog = Join-Path $profile 'logs\main.log'
    if (Test-Path -LiteralPath $mainLog -PathType Leaf) {
        Copy-Item -LiteralPath $mainLog -Destination (Join-Path $EvidenceDir 'app-main.log')
    }
    if ($NativeSettings -eq 'synthetic') {
        Select-String -LiteralPath (Join-Path $EvidenceDir 'app.err.log') -Pattern '^\[settings-qa\] ' |
            ForEach-Object { $_.Line } |
            Set-Content -LiteralPath (Join-Path $EvidenceDir 'installed-settings-host.log')
    }
}

if ($VerifyBroker) {
    $broker = Join-Path $installDir "resources\native-agent\muskeg-native-broker.exe"
    if ($settingsError) { Write-Warning $settingsError.Exception.Message }
    & (Join-Path $PSScriptRoot "windows-broker-user.ps1") -Broker $broker -EvidenceDir $EvidenceDir `
        -SettingsRefusalsOnly:($NativeSettings -eq 'synthetic')
}
if ($settingsError) { throw $settingsError }
