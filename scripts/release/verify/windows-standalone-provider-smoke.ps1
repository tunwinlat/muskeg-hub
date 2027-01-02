# Installed Pi loopback smoke only. Run in an isolated, disposable Windows GUI user.
# Example: -Installer <path> -ExpectedSha256 <digest> -SourceSha <40-hex-commit> -EvidenceDir <new-private-dir>
# SourceSha is supplied by the operator; this script does not establish provenance or bind it to the installer.
# Only result.json is intended for sharing after review. Seed, profile and logs may contain paths or secrets:
# keep them private. The registered NSIS install is not uninstalled or deleted by this script.
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ExpectedSha256,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{40}$')][string]$SourceSha,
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
$node = (Get-Command node -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
& $node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)'
if ($LASTEXITCODE -ne 0) { throw 'Node 22 or newer is required.' }
$Installer = (Resolve-Path -LiteralPath $Installer).Path
$hash = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()
if ($hash -ne $ExpectedSha256.ToLowerInvariant()) { throw 'Installer SHA-256 does not match the supplied digest.' }
$evidence = (New-Item -ItemType Directory -Path $EvidenceDir).FullName
$install = Join-Path $evidence 'Installed Muskeg Hub'
$exe = Join-Path $install 'Muskeg Hub.exe'
$isolatedHome = Join-Path $evidence 'Home'
$profile = Join-Path $evidence 'Electron Profile'
$temp = Join-Path $evidence 'Temp'
$config = Join-Path $evidence 'App Config'
$seed = Join-Path $evidence 'seed.json'
$receipt = Join-Path $evidence 'chat-receipt.json'
$helper = Join-Path $PSScriptRoot 'cdp.mjs'
$smoke = Join-Path $PSScriptRoot 'windows-standalone-provider-smoke.mjs'
$osCaption = $null; $osBuild = $null; $osProductType = $null; $tokenElevated = $null
try {
    $osInfo = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
    $osCaption = $osInfo.Caption; $osBuild = $osInfo.BuildNumber; $osProductType = [int]$osInfo.ProductType
} catch { Write-Verbose 'Windows OS metadata unavailable.' }
try {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MuskegSmokeToken {
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr t, int kind, out int value, int size, out int length);
  public static bool Elevated() {
    IntPtr token; int value, length;
    if (!OpenProcessToken(GetCurrentProcess(), 8, out token)) throw new InvalidOperationException("token unavailable");
    try { if (!GetTokenInformation(token, 20, out value, 4, out length) || length != 4) throw new InvalidOperationException("elevation unavailable"); return value != 0; }
    finally { CloseHandle(token); }
  }
}
'@ -ErrorAction Stop
    $tokenElevated = [MuskegSmokeToken]::Elevated()
} catch { Write-Verbose 'Process elevation metadata unavailable.' }
$result = [ordered]@{
    schema = 'windows-standalone-provider-smoke/v1'; status = 'failed'; installerSha256 = $hash
    evidenceClass = 'synthetic-pi-smoke-only'; declaredSourceSha = $SourceSha.ToLowerInvariant()
    sourceBinding = 'operator-supplied; installer provenance not verified by this script'
    osCaption = $osCaption; osBuildNumber = $osBuild; osProductType = $osProductType
    processTokenElevated = $tokenElevated; architecture = $env:PROCESSOR_ARCHITECTURE
    qualification = 'not-qualified; Windows 11 and standard-user context require independent review'
    installedVersion = $null; localAttachment = 'not completed'; piLoopback = 'not completed'; restart = 'not completed'
    limitations = @('Synthetic Pi loopback only; no real vendor authentication or Native Codex/Claude turn.', 'Renderer RPC, not composer UI; no permission, cancellation, upgrade or cross-attachment qualification.')
}
$app = $null
function Invoke-Node([string]$Name, [string[]]$Arguments) {
    & $node @Arguments *> (Join-Path $evidence "node-$Name.log")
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
    Invoke-Node -Name "ready-$Name" -Arguments @($helper, "$Port", 'wait-ready', '120')
}
try {
    # Keep only OS/session variables needed by the disposable Windows account. The Node path was
    # resolved before clearing the environment; no provider or vendor executable is taken from PATH.
    $keep = @('SystemRoot', 'WINDIR', 'SystemDrive', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'CommonProgramFiles', 'CommonProgramFiles(x86)', 'COMSPEC', 'PATHEXT', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION')
    Get-ChildItem Env: | Where-Object { $_.Name -notin $keep } |
        ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process') }
    $env:HOME = $isolatedHome; $env:TEMP = $temp; $env:TMP = $temp; $env:TMPDIR = $temp
    $env:CRAFT_CONFIG_DIR = $config; $env:MUSKEG_DISABLE_UPDATES = '1'
    $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
    New-Item -ItemType Directory -Path $isolatedHome, $profile, $temp | Out-Null
    $setup = Start-Process -FilePath $Installer -ArgumentList "/S /D=$install" -PassThru
    if (-not $setup.WaitForExit(300000)) { $setup.Kill($true); throw 'NSIS install timed out.' }
    if ($setup.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'NSIS installation failed.' }
    foreach ($relative in @('resources\app\vendor\bun\bun.exe', 'resources\app\resources\pi-agent-server\index.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $install $relative) -PathType Leaf)) { throw "Required installed Pi runtime missing: $relative" }
    }
    $result.installedVersion = (Get-Item -LiteralPath $exe).VersionInfo.ProductVersion
    Start-OwnedApp 'first'
    Invoke-Node -Name 'turn' -Arguments @($smoke, "$Port", 'turn', $isolatedHome, $seed, $receipt)
    $result.localAttachment = 'pass'; $result.piLoopback = 'pass'
    Stop-OwnedApp -RequireGraceful
    Start-OwnedApp 'restart'
    Invoke-Node -Name 'verify' -Arguments @($smoke, "$Port", 'verify', $isolatedHome, $seed, $receipt)
    $result.restart = 'pass'; $result.status = 'passed'
} catch {
    # Diagnostics can contain paths and process output; never print them into the session transcript.
    try { $_.ToString() | Set-Content -LiteralPath (Join-Path $evidence 'failure-private.log') -Encoding utf8 } catch { }
} finally {
    try { Stop-OwnedApp } catch {
        $result.status = 'failed'
        try { $_.ToString() | Add-Content -LiteralPath (Join-Path $evidence 'failure-private.log') -Encoding utf8 } catch { }
    }
    $publicResult = $result | ConvertTo-Json -Depth 4
    $publicResult | Set-Content -LiteralPath (Join-Path $evidence 'result.json') -Encoding utf8
    Write-Output $publicResult
}
if ($result.status -ne 'passed') { throw 'Installed smoke failed.' }
