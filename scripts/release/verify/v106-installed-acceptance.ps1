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
    [ValidateRange(1024, 65535)][int]$Port = 9337,
    [ValidateSet('Baseline', 'Candidate')][string]$Mode = 'Baseline',
    [string]$BuildBinding,
    [ValidatePattern('\A[a-f0-9]{40}\z')][string]$HarnessSha
)
$ErrorActionPreference = 'Stop'
if ($Mode -eq 'Candidate') {
    if (-not $IsWindows -or -not $BuildBinding -or -not $HarnessSha) {
        throw 'Windows candidate requires Windows, an exact harness commit and Release build binding.'
    }
    $checkout = (git -C $PSScriptRoot rev-parse --verify HEAD)
    if ($LASTEXITCODE -ne 0 -or $checkout -cne $HarnessSha) { throw 'Candidate harness commit does not match.' }
    $binding = Get-Content -Raw -LiteralPath $BuildBinding | ConvertFrom-Json
    if ($binding.schema -cne 'v106-installed-release-metadata/v1' -or
        $binding.harnessSha -cne $HarnessSha -or $binding.releaseSourceSha -cne $SourceSha.ToLowerInvariant() -or
        $binding.releaseRunId -cne $ReleaseRunId -or $binding.releaseArtifactId -cne $ReleaseArtifactId -or
        $binding.releaseRunLatestAttempt -lt 1 -or
        $binding.expectedArtifactArchiveDigest -cnotmatch '\Asha256:[a-f0-9]{64}\z' -or
        $binding.sha256SumsSha256 -cnotmatch '\A[a-f0-9]{64}\z') {
        throw 'Candidate Release build binding does not match.'
    }
    $Installer = (Resolve-Path -LiteralPath $Installer).Path
    if ((Split-Path $Installer -Leaf) -cne 'Muskeg-Hub-x64.exe') { throw 'Expected the canonical Release NSIS installer.' }
    $observedHash = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($observedHash -cne $ExpectedSha256.ToLowerInvariant() -or $observedHash -cne $binding.windowsPackageSha256) {
        throw 'Candidate installer SHA-256 mismatch.'
    }
    if (Test-Path -LiteralPath $EvidenceDir) { throw 'Evidence directory must not exist.' }
    $evidence = (New-Item -ItemType Directory -Path $EvidenceDir).FullName
    # A fresh user or a Windows Server runner does not establish loopback-only egress,
    # trusted Windows 11 host identity, or ownership across NSIS/helper descendants.
    $module = Join-Path $PSScriptRoot 'v106-installed-acceptance-runner.mjs'
    $trackedPaths = @(':(top)scripts/release/verify/v106-installed-acceptance.ps1',
        ':(top)scripts/release/verify/v106-installed-acceptance-runner.mjs')
    git -C $PSScriptRoot diff --quiet $HarnessSha -- $trackedPaths
    if ($LASTEXITCODE -ne 0) { throw 'Candidate runner differs from the expected commit.' }
    $node = (Get-Command node -CommandType Application -TotalCount 1).Source
    $json = & $node $module windows-blocked $HarnessSha $binding.releaseSourceSha $observedHash `
        $ReleaseRunId $ReleaseArtifactId $binding.releaseRunLatestAttempt `
        $binding.expectedArtifactArchiveDigest $binding.sha256SumsSha256
    if ($LASTEXITCODE -ne 0) { throw 'Candidate result serialization failed.' }
    $json | Set-Content -LiteralPath (Join-Path $evidence 'result.json')
    Write-Output $json
    throw 'Windows installed candidate is blocked before installer execution.'
}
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

function Resolve-DisposableProfile([string]$UserProfile, [string]$Roaming, [string]$Local) {
    foreach ($path in @($UserProfile, $Roaming, $Local)) {
        if (-not [IO.Path]::IsPathFullyQualified($path)) { throw 'Windows known profile directory is unavailable.' }
    }
    $profile = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($UserProfile))
    $roamingPath = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Roaming))
    $localPath = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Local))
    $comparison = [StringComparison]::OrdinalIgnoreCase
    if (-not $roamingPath.Equals((Join-Path $profile 'AppData\Roaming'), $comparison) -or
        -not $localPath.Equals((Join-Path $profile 'AppData\Local'), $comparison)) {
        throw 'Redirected Windows profile folders are unsupported.'
    }
    return @{ USERPROFILE = $profile; APPDATA = $roamingPath; LOCALAPPDATA = $localPath }
}

function Test-PlainDirectoryPath([string]$Path) {
    $ancestors = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    for ($directory = [IO.DirectoryInfo]::new($Path); $null -ne $directory; $directory = $directory.Parent) {
        $ancestors.Push($directory)
    }
    foreach ($directory in $ancestors) {
        $attributes = [IO.File]::GetAttributes($directory.FullName)
        if ($attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or
            -not $attributes.HasFlag([IO.FileAttributes]::Directory)) { return $false }
    }
    return $true
}

$knownProfile = Resolve-DisposableProfile ([Environment]::GetFolderPath('UserProfile')) `
    ([Environment]::GetFolderPath('ApplicationData')) ([Environment]::GetFolderPath('LocalApplicationData'))
$profileRoot = [IO.Path]::GetPathRoot($knownProfile.USERPROFILE)
if ($profileRoot -notmatch '\A[A-Za-z]:\\\z' -or $knownProfile.USERPROFILE -eq $profileRoot -or
    [IO.DriveInfo]::new($profileRoot).DriveType -ne [IO.DriveType]::Fixed) {
    throw 'Expected a disposable Windows profile on a local fixed drive.'
}
foreach ($name in $knownProfile.Keys) {
    $value = [Environment]::GetEnvironmentVariable($name)
    if ([string]::IsNullOrEmpty($value) -or -not [IO.Path]::IsPathFullyQualified($value) -or
        -not $knownProfile[$name].Equals([IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($value)),
            [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Process environment does not match the Windows known profile folders.'
    }
    if (-not (Test-PlainDirectoryPath $knownProfile[$name])) {
        throw 'Windows known profile folder traverses a reparse point.'
    }
}
$profilePaths = [ordered]@{
    'default-install' = Join-Path $knownProfile.LOCALAPPDATA 'Programs\muskeg-hub'
    'electron-roaming' = Join-Path $knownProfile.APPDATA 'Muskeg Hub'
    'package-roaming' = Join-Path $knownProfile.APPDATA 'muskeg-hub'
    'updater-cache' = Join-Path $knownProfile.LOCALAPPDATA 'muskeg-hub-updater'
    'default-hub-config' = Join-Path $knownProfile.USERPROFILE '.craft-agent'
}
$profilePrefix = $knownProfile.USERPROFILE + [IO.Path]::DirectorySeparatorChar
foreach ($path in $profilePaths.Values) {
    if (-not [IO.Path]::GetFullPath($path).StartsWith($profilePrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Fixed cleanup target is outside the disposable Windows profile.'
    }
}
function Get-ProfileResidue {
    foreach ($entry in $profilePaths.GetEnumerator()) {
        try {
            $null = Get-Item -LiteralPath $entry.Value -Force -ErrorAction Stop
            $entry
        } catch [Management.Automation.ItemNotFoundException] {
            # The fixed path is absent.
        }
    }
}
if ((Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue) -or (Get-InstallEntries) -or
    (Get-ProfileResidue)) {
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
    uninstall = [ordered]@{ status = 'not-started'; exitCode = $null }
    profileResidue = [ordered]@{ status = 'not-checked'; labels = @() }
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
        if (-not $process.WaitForExit($Timeout * 1000)) {
            $result.helperFailure = [ordered]@{ step = $Log; status = 'timeout'; exitCode = $null }
            throw "Timed out during $Log."
        }
        if ($process.ExitCode -ne 0) {
            $result.helperFailure = [ordered]@{ step = $Log; status = 'nonzero-exit'; exitCode = $process.ExitCode }
            throw "Process failed during $Log."
        }
    } finally {
        Stop-OwnedProcess $process
        $process.Dispose()
    }
}

function Get-Listener {
    # Use the Windows cmdlet's native port and state filters, as in the installed Pi smoke.
    try {
        NetTCPIP\Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop
    } catch {
        if ($_.CategoryInfo.Category -ne [Management.Automation.ErrorCategory]::ObjectNotFound -or
            $_.FullyQualifiedErrorId -notlike 'CmdletizationQuery_NotFound*') { throw }
    }
}

function Assert-AppRunning {
    $app.Refresh()
    if ($app.HasExited) {
        $result.launch.listenerOwnership = 'app-exited'
        $result.launch.appExitCode = $app.ExitCode
        throw 'Owned app is no longer running.'
    }
}

function Require-OwnedListener {
    Assert-AppRunning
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

function Test-OwnedRegistration($Entry) {
    return ($Entry.PSPath -like '*HKEY_CURRENT_USER*' -and
        $Entry.UninstallString -eq "`"$uninstaller`" /currentuser")
}

$removeProfileResidue = {
    $ErrorActionPreference = 'Stop'
    $targets = ConvertFrom-Json -InputObject $env:V106_OWNED_PROFILE_TARGETS -AsHashtable
    $scanClock = [Diagnostics.Stopwatch]::StartNew()
    $entriesChecked = 0
    foreach ($path in $targets.Values) {
        # Check the path from the drive root down before opening descendants.
        if (-not (Test-PlainDirectoryPath $path)) { exit 20 }
        $pending = [Collections.Generic.Stack[string]]::new()
        $pending.Push($path)
        while ($pending.Count) {
            foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($pending.Pop())) {
                $entriesChecked++
                if ($entriesChecked -gt 50000 -or $scanClock.Elapsed.TotalSeconds -gt 15) { exit 21 }
                $attributes = [IO.File]::GetAttributes($entry)
                if ($attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { exit 20 }
                if ($attributes.HasFlag([IO.FileAttributes]::Directory)) { $pending.Push($entry) }
            }
        }
    }
    # The account is disposable and the installed app and uninstaller have exited.
    # Only the fixed, preflight-absent directories validated above are passed here.
    foreach ($path in $targets.Values) {
        Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
    }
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
    New-Item -ItemType Directory -Path $scratch, $temp, $isolatedHome, $profile | Out-Null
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

    $result.phase = 'profile-before-install'
    if (Get-ProfileResidue) { throw 'Unexpected app state appeared before setup.' }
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
    if (-not (Test-OwnedRegistration $registration[0])) {
        throw 'Expected the per-user uninstall command for the owned installation.'
    }
    $result.launch.registration = 'per-user'

    $result.phase = 'owned-local-launch'
    # Match the installed Pi smoke's Windows shell profile on the fresh disposable account.
    # Explicit directories isolate Electron, Hub config, HOME and temporary files.
    $env:CRAFT_CONFIG_DIR = Join-Path $scratch 'Hub Config'
    if ((Get-Process -Name 'Muskeg Hub' -ErrorAction SilentlyContinue) -or (Get-Listener)) {
        throw 'Expected a fresh owned launch after silent installation.'
    }
    $app = Start-Process -FilePath $exe -WorkingDirectory $install -PassThru `
        -ArgumentList "--remote-debugging-port=$Port --user-data-dir=`"$profile`"" `
        -RedirectStandardOutput (Join-Path $evidence 'app-private.out.log') -RedirectStandardError (Join-Path $evidence 'app-private.err.log')
    $result.phase = 'owned-loopback-listener'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-AppRunning
        $result.launch.listenerOwnership = 'query-failed'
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
        if ($setupStarted -and (Test-Path -LiteralPath $uninstaller -PathType Leaf)) {
            $cleanupPhase = 'verify-uninstall-target'
            $entries = @(Get-InstallEntries)
            if ($entries.Count -ne 1 -or -not (Test-OwnedRegistration $entries[0])) {
                throw 'Cannot identify the owned per-user uninstall target.'
            }
            # Match electron-builder's synchronous NSIS invocation. The executable copy and
            # working directory are outside the install target that the uninstaller deletes.
            $cleanupPhase = 'run-uninstaller'
            $cleanupDir = (New-Item -ItemType Directory -Path (Join-Path $scratch 'Uninstall')).FullName
            $cleanupUninstaller = Join-Path $cleanupDir (Split-Path $uninstaller -Leaf)
            Copy-Item -LiteralPath $uninstaller -Destination $cleanupUninstaller
            $result.uninstall.status = 'launch-failed'
            $uninstallProcess = Start-Process -FilePath $cleanupUninstaller -WorkingDirectory $cleanupDir `
                -ArgumentList "/S /currentuser _?=$install" -PassThru
            try {
                $result.uninstall.status = 'timeout'
                if (-not $uninstallProcess.WaitForExit(120000)) { throw 'Uninstall timed out.' }
                $result.uninstall.exitCode = $uninstallProcess.ExitCode
                $result.uninstall.status = 'nonzero-exit'
                if ($uninstallProcess.ExitCode -ne 0) { throw 'Uninstaller returned a nonzero exit code.' }
                $result.uninstall.status = 'exited'
            } finally {
                Stop-OwnedProcess $uninstallProcess
                $uninstallProcess.Dispose()
            }
        }
        $cleanupPhase = 'verify-uninstall'
        if ($setupStarted -and ((Test-Path -LiteralPath $install) -or (Get-InstallEntries))) {
            throw 'NSIS did not remove the owned installation and registration.'
        }
        if ($result.uninstall.status -eq 'exited') { $result.uninstall.status = 'verified' }
        $cleanupPhase = 'verify-disposable-profile'
        $residue = @(Get-ProfileResidue)
        $result.profileResidue.labels = @($residue | ForEach-Object Key)
        $result.profileResidue.status = 'clear'
        if ($residue.Count) {
            $result.profileResidue.status = 'unexpected'
            if ($result.uninstall.status -ne 'verified') {
                throw 'Cannot remove profile residue before verified uninstall.'
            }
            $targets = [ordered]@{}
            foreach ($entry in $residue) { $targets[$entry.Key] = $entry.Value }
            $env:V106_OWNED_PROFILE_TARGETS = $targets | ConvertTo-Json -Compress
            try {
                $cleanupPhase = 'remove-disposable-profile-residue'
                $result.profileResidue.status = 'disposition-failed'
                $pathCheck = "function Test-PlainDirectoryPath { ${function:Test-PlainDirectoryPath} }`n"
                $command = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($pathCheck + $removeProfileResidue.ToString()))
                Invoke-BoundedProcess $pwsh "-NoProfile -NonInteractive -EncodedCommand $command" 45 'profile-cleanup-private'
            } finally {
                Remove-Item Env:V106_OWNED_PROFILE_TARGETS
            }
            $cleanupPhase = 'verify-disposable-profile'
            $remaining = @(Get-ProfileResidue)
            if ($remaining.Count) {
                $result.profileResidue.status = 'unexpected'
                $result.profileResidue.remainingLabels = @($remaining | ForEach-Object Key)
                throw 'Unexpected Muskeg Hub state remains outside the isolated directories.'
            }
            $result.profileResidue.status = 'removed'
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
