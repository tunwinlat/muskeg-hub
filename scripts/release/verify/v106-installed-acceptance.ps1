# Requires PowerShell 7 and Node 22+ on a disposable x64 Windows GUI account.
# pwsh -File v106-installed-acceptance.ps1 -Installer <path> -ExpectedSha256 <sha256> -SourceSha <commit>
#   -ReleaseRunId <id> -ReleaseArtifactId <id> -EvidenceDir <new-private-directory> -DisposableUser
# NSIS writes per-user registration and shortcuts. Use a disposable account even with a custom install path.
# Only result.json is intended for sharing. Local callers supply the Release run/artifact binding.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][ValidatePattern('\A[a-fA-F0-9]{64}\z')][string]$ExpectedSha256,
    [Parameter(Mandatory)][ValidatePattern('\A[a-fA-F0-9]{40}\z')][string]$SourceSha,
    [Parameter(Mandatory)][ValidatePattern('\A[1-9][0-9]*\z')][string]$ReleaseRunId,
    [Parameter(Mandatory)][ValidatePattern('\A[1-9][0-9]*\z')][string]$ReleaseArtifactId,
    [Parameter(Mandatory)][string]$EvidenceDir,
    [Parameter(Mandatory)][switch]$DisposableUser,
    [ValidateRange(1024, 65535)][int]$Port = 9337
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or -not [Environment]::UserInteractive -or -not $DisposableUser) {
    throw 'A disposable interactive Windows user and PowerShell 7 are required.'
}
if ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') { throw 'x64 Windows is required.' }
$Installer = (Resolve-Path -LiteralPath $Installer).Path
if ((Split-Path $Installer -Leaf) -cne 'Muskeg-Hub-x64.exe') { throw 'Expected the canonical Release NSIS installer.' }

function Get-InstallEntries {
    $roots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    Get-ItemProperty $roots -ErrorAction SilentlyContinue | Where-Object DisplayName -Like 'Muskeg Hub*'
}
$existingPaths = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\muskeg-hub'),
    (Join-Path $env:APPDATA 'Muskeg Hub'),
    (Join-Path $env:LOCALAPPDATA 'muskeg-hub-updater'),
    (Join-Path $env:USERPROFILE '.craft-agent')
)
if ((Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue) -or (Get-InstallEntries) -or
    ($existingPaths | Where-Object { Test-Path -LiteralPath $_ })) {
    throw 'Existing app state detected. Use a fresh disposable Windows account.'
}
if (Test-Path -LiteralPath $EvidenceDir) { throw 'Evidence directory must not exist.' }
$node = (Get-Command node -CommandType Application -TotalCount 1).Source
$pwsh = Join-Path $PSHOME 'pwsh.exe'
$osInfo = Get-CimInstance -ClassName Win32_OperatingSystem -OperationTimeoutSec 15
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MuskegAcceptanceToken {
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int length);
  public static int Read(IntPtr token, int kind) {
    int value, length;
    if (!GetTokenInformation(token, kind, out value, 4, out length) || length != 4)
      throw new InvalidOperationException("Process token metadata unavailable");
    return value;
  }
}
'@
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    $adminEnabled = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $elevated = [MuskegAcceptanceToken]::Read($identity.Token, 20) -ne 0
    $elevationType = @('unknown', 'default', 'full', 'limited')[[MuskegAcceptanceToken]::Read($identity.Token, 18)]
} finally {
    $identity.Dispose()
}

$evidence = (New-Item -ItemType Directory -Path $EvidenceDir).FullName
$scratch = Join-Path $evidence 'scratch'
$install = Join-Path $scratch 'Installed Muskeg Hub'
$exe = Join-Path $install 'Muskeg Hub.exe'
$uninstaller = Join-Path $install 'Uninstall Muskeg Hub.exe'
$isolatedHome = Join-Path $scratch 'Home'
$profile = Join-Path $scratch 'Electron Profile'
$appData = Join-Path $scratch 'Roaming'
$localAppData = Join-Path $scratch 'Local'
$temp = Join-Path $scratch 'Temp'
$result = [ordered]@{
    schema = 'v106-installed-acceptance/v1'; status = 'failed'; phase = 'package-verification'; cleanup = 'pass'
    evidenceClass = 'installed-local-setup-only'; packageName = 'Muskeg-Hub-x64.exe'
    expectedSha256 = $ExpectedSha256.ToLowerInvariant(); observedSha256 = $null
    sourceSha = $SourceSha.ToLowerInvariant(); releaseRunId = $ReleaseRunId; releaseArtifactId = $ReleaseArtifactId
    sourceBinding = 'supplied inputs; see Release metadata verification'
    os = [ordered]@{
        platform = 'windows'; caption = $osInfo.Caption; buildNumber = $osInfo.BuildNumber
        operatingSystemSku = [int]$osInfo.OperatingSystemSKU; productType = [int]$osInfo.ProductType; architecture = 'x64'
        tokenElevated = $elevated; tokenElevationType = $elevationType; administratorsRoleEnabled = $adminEnabled
    }
    launch = [ordered]@{ mode = 'silent-nsis'; installerExitCode = $null; installedExeSha256 = $null }
    providerAcceptance = 'not exercised'; version = $null
}
$environment = @{}
Get-ChildItem Env: | ForEach-Object { $environment[$_.Name] = $_.Value }
$app = $null
$setupStarted = $false

function Stop-OwnedProcess([Diagnostics.Process]$Process, [switch]$Graceful) {
    if ($null -eq $Process -or $Process.HasExited) { return }
    if ($Graceful) {
        $null = $Process.CloseMainWindow()
        if ($Process.WaitForExit(10000)) { return }
    }
    $Process.Kill($true)
    if (-not $Process.WaitForExit(10000)) { throw 'Owned process did not stop.' }
}

function Invoke-BoundedProcess([string]$File, [string]$Arguments, [int]$Timeout, [string]$Log) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -WorkingDirectory $evidence -PassThru `
        -RedirectStandardOutput (Join-Path $evidence "$Log.out.log") -RedirectStandardError (Join-Path $evidence "$Log.err.log")
    try {
        if (-not $process.WaitForExit($Timeout * 1000)) { throw "Timed out during $Log." }
        if ($process.ExitCode -ne 0) { throw "Process failed during $Log." }
    } finally {
        Stop-OwnedProcess $process
        $process.Dispose()
    }
}

function Get-Listener {
    # A filtered CIM query emits an error when it finds no matching instance.
    # Query the table first so an empty port is distinct from a failed query.
    NetTCPIP\Get-NetTCPConnection -ErrorAction Stop |
        Where-Object { $_.State -eq 'Listen' -and $_.LocalPort -eq $Port }
}

function Require-OwnedListener {
    $result.launch.listenerOwnership = 'app-exited'
    if ($app.HasExited) { throw 'Owned app is no longer running.' }
    $result.launch.listenerOwnership = 'query-failed'
    $listeners = @(Get-Listener)
    if ($listeners.Count -ne 1) {
        $result.launch.listenerOwnership = if ($listeners.Count -eq 0) { 'missing' } else { 'ambiguous' }
        throw 'Expected exactly one CDP listener.'
    }
    if ($listeners[0].LocalAddress -ne '127.0.0.1' -or $listeners[0].OwningProcess -ne $app.Id) {
        $result.launch.listenerOwnership = 'wrong-address-or-owner'
        throw 'Expected a loopback CDP listener owned by the installed app.'
    }
    $result.launch.listenerOwnership = 'verified'
}

try {
    $result.phase = 'loopback-preflight'
    $result.launch.listenerPreflight = 'query-failed'
    # PowerShell still needs its module search path to load the Windows CIM cmdlet.
    # Load the system module before removing inherited variables from child launches.
    $netTcpModule = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules\NetTCPIP\NetTCPIP.psd1'
    Import-Module -Name $netTcpModule -ErrorAction Stop
    if (Get-Listener) {
        $result.launch.listenerPreflight = 'occupied'
        throw 'CDP port already occupied.'
    }
    $result.launch.listenerPreflight = 'clear'
    $result.phase = 'package-verification'

    # Preserve only the OS values required by the disposable account's per-user NSIS installer.
    $keep = @('SystemRoot', 'WINDIR', 'SystemDrive', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
        'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CommonProgramFiles(x86)',
        'COMSPEC', 'PATHEXT', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH',
        'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'PROCESSOR_LEVEL', 'PROCESSOR_REVISION')
    Get-ChildItem Env: | Where-Object { $_.Name -notin $keep } |
        ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process') }
    $env:Path = "$env:SystemRoot\System32;$env:SystemRoot"
    New-Item -ItemType Directory -Path $scratch, $temp, $isolatedHome, $profile, $appData, $localAppData | Out-Null
    $env:HOME = $isolatedHome
    $env:TEMP = $temp
    $env:TMP = $temp
    $env:TMPDIR = $temp
    $env:MUSKEG_DISABLE_UPDATES = '1'
    Invoke-BoundedProcess $node '-e "if (+process.versions.node.split(''.'')[0] < 22) process.exit(1)"' 10 'node-version-private'
    $staged = Join-Path $scratch 'Muskeg-Hub-x64.exe'
    Copy-Item -LiteralPath $Installer -Destination $staged
    $result.observedSha256 = (Get-FileHash -LiteralPath $staged -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($result.observedSha256 -ne $result.expectedSha256) { throw 'Installer SHA-256 mismatch.' }

    $result.phase = 'nsis-install'
    $setupStarted = $true
    # Use the same one-click invocation as the Release installed smoke. The package
    # defaults to per-user and the registration below must independently confirm it.
    $setup = Start-Process -FilePath $staged -ArgumentList "/S /D=$install" -PassThru
    try {
        if (-not $setup.WaitForExit(300000)) { throw 'NSIS installation timed out.' }
        $result.launch.installerExitCode = $setup.ExitCode
        if ($setup.ExitCode -ne 0) { throw 'NSIS installation failed.' }
    } finally {
        Stop-OwnedProcess $setup
        $setup.Dispose()
    }
    $result.phase = 'nsis-installed-executable'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Expected the owned installed executable.' }
    $result.launch.installedExeSha256 = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
    $result.phase = 'nsis-installed-uninstaller'
    if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'Expected the owned installed uninstaller.' }
    $result.phase = 'nsis-registration-count'
    $registration = @(Get-InstallEntries)
    if ($registration.Count -ne 1) { throw 'Expected one NSIS uninstall registration.' }
    $result.phase = 'nsis-registration-scope'
    if ($registration[0].PSPath -notlike '*HKEY_CURRENT_USER*') { throw 'Expected per-user NSIS registration.' }
    $result.phase = 'nsis-registration-command'
    if ($registration[0].UninstallString -ne "`"$uninstaller`" /currentuser") {
        throw 'Expected the per-user uninstall command for the owned installation.'
    }
    $result.launch.registration = 'per-user'

    $result.phase = 'owned-local-launch'
    $env:USERPROFILE = $isolatedHome
    $env:HOMEDRIVE = [IO.Path]::GetPathRoot($isolatedHome).TrimEnd('\')
    $env:HOMEPATH = $isolatedHome.Substring($env:HOMEDRIVE.Length)
    $env:APPDATA = $appData
    $env:LOCALAPPDATA = $localAppData
    $env:CRAFT_CONFIG_DIR = Join-Path $scratch 'Hub Config'
    $app = Start-Process -FilePath $exe -WorkingDirectory $install -PassThru `
        -ArgumentList "--remote-debugging-address=127.0.0.1 --remote-debugging-port=$Port --user-data-dir=`"$profile`"" `
        -RedirectStandardOutput (Join-Path $evidence 'app-private.out.log') -RedirectStandardError (Join-Path $evidence 'app-private.err.log')
    $result.phase = 'owned-loopback-listener'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        if ($app.HasExited) { throw 'App exited before opening CDP.' }
        $listeners = @(Get-Listener)
        if ($listeners.Count) { break }
        Start-Sleep -Milliseconds 500
    } while ($clock.Elapsed.TotalSeconds -lt 120)
    $cdp = Join-Path $PSScriptRoot 'cdp.mjs'
    Require-OwnedListener
    $result.phase = 'local-renderer-ready'
    Invoke-BoundedProcess $node "`"$cdp`" $Port wait-ready 120" 185 'ready-private'
    Require-OwnedListener
    $result.phase = 'local-update-info'
    Invoke-BoundedProcess $node "`"$cdp`" $Port update-info" 65 'update-info-private'
    $result.phase = 'local-version-and-updater'
    $info = Get-Content -Raw -LiteralPath (Join-Path $evidence 'update-info-private.out.log') | ConvertFrom-Json
    if ($info.current -ne '1.0.6' -or $info.supported -ne $false -or $info.reason -ne 'disabled') {
        throw 'Expected packaged version 1.0.6 with the updater disabled.'
    }
    $result.version = $info.current
    $result.phase = 'local-attachment-assertions'
    $qa = Join-Path $PSScriptRoot 'v106-installed-acceptance.mjs'
    $qaSeed = Join-Path $scratch 'qa-seed.json'
    $qaReceipt = Join-Path $evidence 'assertions.json'
    Require-OwnedListener
    Invoke-BoundedProcess $node "`"$cdp`" $Port seed `"$qaSeed`" `"$isolatedHome`"" 90 'seed-private'
    Require-OwnedListener
    Invoke-BoundedProcess $node "`"$qa`" --mode baseline --cdp-port $Port --home `"$isolatedHome`" --seed `"$qaSeed`" --receipt `"$qaReceipt`"" 120 'qa-private'
    if (-not (Test-Path -LiteralPath $qaReceipt -PathType Leaf)) { throw 'Baseline assertion receipt is missing.' }
    Require-OwnedListener
    $result.phase = 'complete'
    $result.status = 'passed'
} catch {
    $_.ToString() | Set-Content -LiteralPath (Join-Path $evidence 'failure-private.log')
} finally {
    try {
        $cleanupPhase = 'stop-app'
        Stop-OwnedProcess $app -Graceful
        if ($null -ne $app) { $app.Dispose() }
        if (Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue) { throw 'App process still running on disposable host.' }
        $cleanupPhase = 'restore-profile'
        foreach ($name in @('USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA')) {
            [Environment]::SetEnvironmentVariable($name, $environment[$name], 'Process')
        }
        if ($setupStarted -and (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
            # Run a separate copy with an explicit install target so NSIS waits for the actual uninstall.
            $cleanupPhase = 'run-uninstaller'
            $cleanupUninstaller = Join-Path $scratch 'cleanup-uninstaller.exe'
            Copy-Item -LiteralPath $uninstaller -Destination $cleanupUninstaller
            Invoke-BoundedProcess $cleanupUninstaller "/S /currentuser _?=$install" 90 'uninstall-private'
        }
        $cleanupPhase = 'verify-uninstall'
        if ($setupStarted -and ((Test-Path -LiteralPath $exe) -or (Get-InstallEntries))) {
            throw 'NSIS did not remove the owned installation and registration.'
        }
        if (Test-Path -LiteralPath $scratch) {
            $cleanupPhase = 'remove-scratch'
            $env:V106_OWNED_SCRATCH = $scratch
            $command = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(
                'Remove-Item -LiteralPath $env:V106_OWNED_SCRATCH -Recurse -Force -ErrorAction Stop'))
            Invoke-BoundedProcess $pwsh "-NoProfile -NonInteractive -EncodedCommand $command" 30 'cleanup-private'
            if (Test-Path -LiteralPath $scratch) { throw 'Scratch directory remains.' }
        }
    } catch {
        $result.cleanup = 'failed'
        $result.cleanupPhase = $cleanupPhase
        $result.status = 'failed'
        $_.ToString() | Add-Content -LiteralPath (Join-Path $evidence 'failure-private.log')
    } finally {
        Get-ChildItem Env: | Where-Object { -not $environment.ContainsKey($_.Name) } |
            ForEach-Object { [Environment]::SetEnvironmentVariable($_.Name, $null, 'Process') }
        foreach ($name in $environment.Keys) { [Environment]::SetEnvironmentVariable($name, $environment[$name], 'Process') }
    }
    $json = $result | ConvertTo-Json -Depth 5
    $json | Set-Content -LiteralPath (Join-Path $evidence 'result.json')
    Write-Output $json
}
if ($result.status -ne 'passed') { throw 'Installed rehearsal failed. Review its private evidence directory.' }
