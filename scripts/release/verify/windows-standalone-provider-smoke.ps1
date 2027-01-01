# Installed Pi loopback smoke only. Run in an isolated, disposable Windows GUI user.
# It registers an NSIS install; it does not uninstall or delete the user's data.
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedSha256,
    [Parameter(Mandatory)][string]$EvidenceDir,
    [ValidateRange(1024, 65535)][int]$Port = 9337
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'PowerShell 7 on Windows is required.' }
if (Test-Path -LiteralPath $EvidenceDir) { throw 'Evidence directory must not exist.' }
if (Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue) { throw 'An app process already exists; use a disposable user.' }
$existing = @(Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue | Where-Object DisplayName -EQ 'Muskeg Hub')
if ($existing.Count -or (Test-Path (Join-Path $env:LOCALAPPDATA 'Programs\muskeg-hub'))) { throw 'Existing install; use a disposable user.' }
if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { throw 'CDP port is already in use.' }
$node = (Get-Command node -CommandType Application -ErrorAction Stop).Source
& $node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
if ($LASTEXITCODE -ne 0) { throw 'Node 22 or newer is required.' }
$Installer = (Resolve-Path -LiteralPath $Installer).Path
$hash = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hash -ne $ExpectedSha256.ToLowerInvariant()) { throw 'Installer SHA-256 does not match the supplied digest.' }
$evidence = (New-Item -ItemType Directory -Path $EvidenceDir).FullName
$install = Join-Path $evidence 'Installed Muskeg Hub'
$exe = Join-Path $install 'Muskeg Hub.exe'
$home = Join-Path $evidence 'Home'
$profile = Join-Path $evidence 'Electron Profile'
$temp = Join-Path $evidence 'Temp'
$config = Join-Path $evidence 'App Config'
$seed = Join-Path $evidence 'seed.json'
$receipt = Join-Path $evidence 'chat-receipt.json'
$helper = Join-Path $PSScriptRoot 'cdp.mjs'
$smoke = Join-Path $PSScriptRoot 'windows-standalone-provider-smoke.mjs'
$result = [ordered]@{
    schema = 'windows-standalone-provider-smoke/v1'; status = 'failed'; installerSha256 = $hash
    os = [System.Environment]::OSVersion.VersionString; architecture = $env:PROCESSOR_ARCHITECTURE
    installedVersion = $null; localAttachment = 'not completed'; piLoopback = 'not completed'; restart = 'not completed'
    limitations = @('Synthetic Pi loopback only; no real vendor authentication or Native Codex/Claude turn.', 'Renderer RPC, not composer UI; no permission, cancellation, upgrade or cross-attachment qualification.')
}
$app = $null
function Invoke-Node([string[]]$Arguments) {
    & $node @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Node check failed with exit code $LASTEXITCODE." }
}
function Stop-OwnedApp([switch]$RequireGraceful) {
    if ($null -ne $script:app) {
        $script:app.Refresh()
        if (-not $script:app.HasExited) {
            $null = $script:app.CloseMainWindow()
            if (-not $script:app.WaitForExit(15000)) {
                $script:app.Kill($true); $null = $script:app.WaitForExit(30000)
                if ($RequireGraceful) { throw 'App required forced termination before restart.' }
            }
        }
        if (-not $script:app.HasExited) { throw 'Owned app did not exit.' }
        $script:app = $null
    }
}
function Start-OwnedApp([string]$Name) {
    if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { throw 'CDP port is already in use.' }
    $script:app = Start-Process -FilePath $exe -WorkingDirectory $install -PassThru `
        -ArgumentList "--remote-debugging-port=$Port --user-data-dir=`"$profile`"" `
        -RedirectStandardOutput (Join-Path $evidence "$Name.out.log") -RedirectStandardError (Join-Path $evidence "$Name.err.log")
    $deadline = [DateTime]::UtcNow.AddSeconds(120)
    do {
        $script:app.Refresh()
        if ($script:app.HasExited) { throw 'App exited before opening CDP.' }
        $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
        if ($listeners.Count) { break }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or $listeners[0].OwningProcess -ne $script:app.Id) { throw 'CDP listener is not the owned local app process.' }
    Invoke-Node @($helper, "$Port", 'wait-ready', '120')
}
try {
    $setup = Start-Process -FilePath $Installer -ArgumentList "/S /D=$install" -PassThru
    if (-not $setup.WaitForExit(300000)) { $setup.Kill($true); throw 'NSIS install timed out.' }
    if ($setup.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'NSIS installation failed.' }
    foreach ($relative in @('resources\app\vendor\bun\bun.exe', 'resources\app\resources\pi-agent-server\index.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $install $relative) -PathType Leaf)) { throw "Required installed Pi runtime missing: $relative" }
    }
    $result.installedVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    Get-ChildItem Env: | Where-Object Name -Match '^(CRAFT_|MUSKEG_|CODEX_|OPENAI_|ANTHROPIC_|AWS_|NODE_|ELECTRON_)' |
        ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process') }
    $env:HOME = $home; $env:TEMP = $temp; $env:TMP = $temp; $env:TMPDIR = $temp
    $env:CRAFT_CONFIG_DIR = $config; $env:MUSKEG_DISABLE_UPDATES = '1'
    $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
    New-Item -ItemType Directory -Path $home, $profile, $temp | Out-Null
    Start-OwnedApp 'first'
    Invoke-Node @($smoke, "$Port", 'turn', $home, $seed, $receipt)
    $result.localAttachment = 'pass'; $result.piLoopback = 'pass'
    Stop-OwnedApp -RequireGraceful
    Start-OwnedApp 'restart'
    Invoke-Node @($smoke, "$Port", 'verify', $home, $seed, $receipt)
    $result.restart = 'pass'; $result.status = 'passed'
} finally {
    try { Stop-OwnedApp } catch { $result.status = 'failed'; Write-Warning $_ }
    $result | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $evidence 'result.json') -Encoding utf8
}
if ($result.status -ne 'passed') { throw 'Installed smoke failed.' }
