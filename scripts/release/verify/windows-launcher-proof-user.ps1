param(
    [Parameter(Mandatory)][string]$ProofDirectory,
    [Parameter(Mandatory)][string]$UserSid,
    [Parameter(Mandatory)][string]$FixturePath,
    [Parameter(Mandatory)][string]$ExtraFixture,
    [Parameter(Mandatory)][string]$WritableFixture
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($identity.User.Value -ne $UserSid -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Launcher proof requires the disposable standard user.'
}

$profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$UserSid"
$profile = [Environment]::ExpandEnvironmentVariables((Get-ItemPropertyValue -LiteralPath $profileKey -Name ProfileImagePath))
$env:TEMP = Join-Path $profile 'AppData\Local\Temp'
New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
$env:LAUNCHER_PROOF_WRITABLE_DIRECTORY = (New-Item -ItemType Directory -Path (Join-Path $profile ('Proof-' + [guid]::NewGuid().ToString('N')))).FullName
$exe = Join-Path $ProofDirectory 'proof-driver.exe'
$fixture = $FixturePath
$env:LAUNCHER_PROOF_FIXTURE_PATH = $fixture

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class ProofHandles {
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeWaitHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(SafeWaitHandle process, uint flags, StringBuilder path, ref int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(SafeWaitHandle process, uint milliseconds);
    [StructLayout(LayoutKind.Sequential)]
    struct FileInfo {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    public static string Identity(string path) {
        using (var handle = CreateFile(path, 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            FileInfo info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            if ((info.Attributes & 0x400) != 0)
                throw new InvalidOperationException("Unexpected reparse point.");
            return $"{info.Volume:X8}:{info.IndexHigh:X8}{info.IndexLow:X8}";
        }
    }
    public static SafeWaitHandle Hold(uint pid, string expectedImage) {
        var handle = OpenProcess(0x00101000, false, pid);
        var path = new StringBuilder(32768);
        int size = path.Capacity;
        if (!handle.IsInvalid && QueryFullProcessImageName(handle, 0, path, ref size) &&
            String.Equals(path.ToString(), expectedImage, StringComparison.OrdinalIgnoreCase) &&
            WaitForSingleObject(handle, 0) == 258)
            return handle;
        handle.Dispose();
        throw new InvalidOperationException("Expected a live process from the exact fixture path.");
    }
}
'@

function Read-ProofLine($Process, [string]$Pattern) {
    $line = $Process.StandardOutput.ReadLineAsync()
    if (!$line.Wait(25000) -or $line.Result -cnotmatch $Pattern) {
        if (!$line.IsCompleted) { throw "Timed out waiting for protocol line matching $Pattern." }
        throw "Expected protocol line matching $Pattern, got $($line.Result)."
    }
    $line.Result
}

function Get-ProofSnapshot($Lane) {
    $result = [ordered]@{}
    $result[$Lane.receiptPath] = [ProofHandles]::Identity($Lane.receiptPath) + ':' +
        (Get-FileHash -LiteralPath $Lane.receiptPath).Hash
    $commit = Join-Path (Split-Path -Parent $Lane.receiptPath) 'launch.commit'
    $result[$commit] = [ProofHandles]::Identity($commit) + ':' + (Get-FileHash -LiteralPath $commit).Hash
    $lease = Join-Path (Split-Path -Parent $Lane.receiptPath) 'lease'
    $result[$lease] = [ProofHandles]::Identity($lease)
    foreach ($path in @($Lane.container, $Lane.scopeProfile, $Lane.workspace)) {
        $result[$path] = [ProofHandles]::Identity($path)
    }
    foreach ($path in @(
        (Join-Path $Lane.container 'local-proof.txt')
        (Join-Path $Lane.scopeProfile 'profile-proof.txt')
        (Join-Path $Lane.workspace 'workspace-proof.txt')
    )) {
        $bytes = [Convert]::ToHexString([IO.File]::ReadAllBytes($path))
        if ($bytes -cne '6669787475726500') { throw 'Expected original fixture data.' }
        $result[$path] = [ProofHandles]::Identity($path) + ':' + $bytes
    }
    $result | ConvertTo-Json -Compress
}

function Start-Lane([string]$LaunchId) {
    $start = [Diagnostics.ProcessStartInfo]::new($exe)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.ArgumentList.Add('--crash')
    $start.ArgumentList.Add($LaunchId)
    $process = [Diagnostics.Process]::Start($start)
    $leader = $null
    try {
        $stderr = $process.StandardError.ReadToEndAsync()
        $null = Read-ProofLine $process '^LAUNCHED$'
        $direct = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($process.Id) AND Name='proof-fixture.exe'")
        if ($direct.Count -ne 1) { throw 'Expected one direct fixture process.' }
        $leaderPid = [uint32]$direct[0].ProcessId
        $leader = [ProofHandles]::Hold($leaderPid, $fixture)
        $null = Read-ProofLine $process '^FIXTURE-RAW-ENTRY$'
        $null = Read-ProofLine $process '^FIXTURE-ENTERED$'
        $null = Read-ProofLine $process '^LOADER-VERIFIED$'
        $null = Read-ProofLine $process "^READY $leaderPid 0 11111 1111 0 0 0 0 1 [01] 1$"
        $container = Read-ProofLine $process '^.+$'
        $scopeProfile = Read-ProofLine $process '^.+$'
        $workspace = Read-ProofLine $process '^.+$'
        $otherProfile = Read-ProofLine $process '^.+$'
        $reservation = Split-Path -Parent $workspace
        if ((Split-Path -Leaf $reservation) -cne "MuskegHubNativeScope-$LaunchId") {
            throw 'Expected the host-assigned reservation.'
        }
        $receiptPath = Join-Path $reservation 'launch.receipt'
        if (!(Test-Path -LiteralPath $receiptPath -PathType Leaf)) { throw 'Launcher did not commit its receipt.' }
        [pscustomobject]@{
            process = $process
            leader = $leader
            stderr = $stderr
            launchId = $LaunchId
            receiptPath = $receiptPath
            container = $container
            scopeProfile = $scopeProfile
            workspace = $workspace
            otherProfile = $otherProfile
        }
    } catch {
        if (!$process.HasExited) { $process.Kill(); $null = $process.WaitForExit(5000) }
        Write-Warning "Fixture broker exit $($process.ExitCode): $($stderr.Result)"
        if ($leader) { $leader.Dispose() }
        $process.Dispose()
        throw
    }
}

function Assert-Unknown([string]$LaunchId) {
    $status = & $exe --inspect restart-fixture $LaunchId
    if ($LASTEXITCODE -ne 0 -or $status -cne 'Unknown') {
        throw "Expected Unknown for recovery refusal, got $status."
    }
}

function Test-StaleAndMissing($Abandoned, $Active) {
    Assert-Unknown ([guid]::NewGuid().ToString('N'))
    Assert-Unknown '..\invalid'
    $receipt = $Abandoned.receiptPath
    $saved = $receipt + '.test-original'
    $commit = Join-Path (Split-Path -Parent $receipt) 'launch.commit'
    $savedCommit = $commit + '.test-original'
    [IO.File]::Move($commit, $savedCommit)
    try {
        Assert-Unknown $Abandoned.launchId
    } finally {
        [IO.File]::Move($savedCommit, $commit)
    }
    [IO.File]::Move($receipt, $saved)
    try {
        Assert-Unknown $Abandoned.launchId
        [IO.File]::Copy($saved, $receipt)
        Assert-Unknown $Abandoned.launchId
    } finally {
        [IO.File]::Move($saved, $receipt, $true)
    }
    $original = [IO.File]::ReadAllBytes($receipt)
    try {
        [IO.File]::WriteAllBytes($receipt, [byte[]]@(1, 2, 3))
        Assert-Unknown $Abandoned.launchId
        [IO.File]::WriteAllBytes($receipt, [IO.File]::ReadAllBytes($Active.receiptPath))
        Assert-Unknown $Abandoned.launchId
    } finally {
        [IO.File]::WriteAllBytes($receipt, $original)
    }
    $lease = Join-Path (Split-Path -Parent $receipt) 'lease'
    $savedLease = $lease + '.test-original'
    [IO.File]::Move($lease, $savedLease)
    try {
        [IO.File]::WriteAllBytes($lease, [byte[]]@())
        Assert-Unknown $Abandoned.launchId
    } finally {
        [IO.File]::Move($savedLease, $lease, $true)
    }
    Write-Output 'PASS missing, uncommitted, truncated, replaced, foreign-scope and stale-lease receipts refused'
}

& $exe --image-refusals
if ($LASTEXITCODE -ne 0) { throw "Unsigned fixture image proof exited $LASTEXITCODE." }
$outsideFixture = Join-Path $env:LAUNCHER_PROOF_WRITABLE_DIRECTORY 'outside-fixture.exe'
Copy-Item -LiteralPath $fixture -Destination $outsideFixture
foreach ($path in @($outsideFixture, $ExtraFixture, $WritableFixture)) {
    & $exe --root-refusal $path
    if ($LASTEXITCODE -ne 0) { throw "Runtime root refusal exited $LASTEXITCODE." }
}
Write-Output 'PASS launcher refused unprotected paths and extra files in the runtime directory'

$lanes = [Collections.Generic.List[object]]::new()
try {
    $abandoned = Start-Lane ([guid]::NewGuid().ToString('N'))
    $lanes.Add($abandoned)
    $active = Start-Lane ([guid]::NewGuid().ToString('N'))
    $lanes.Add($active)
    foreach ($lane in $lanes) {
        Write-Output "RECEIPT persisted outside LPAC sha256=$((Get-FileHash -LiteralPath $lane.receiptPath).Hash)"
    }
    Write-Output 'PASS raw PE entry and PID-matched READY for both live detached single-process fixtures'
    Write-Output 'PASS effective loader mitigations, nonwritable System32 CWD, and fixture module origins'
    Write-Output 'PASS fixture denied write and deletion rights in its runtime directory'
    Write-Output 'PASS LPAC fixture denied read, write and delete access to the broker receipt'
    $abandonedBefore = Get-ProofSnapshot $abandoned
    $activeBefore = Get-ProofSnapshot $active
    $unrelated = Join-Path $abandoned.otherProfile 'protected.txt'
    $unrelatedBefore = [ProofHandles]::Identity($unrelated)
    $unrelatedProfileBefore = [ProofHandles]::Identity($abandoned.otherProfile)
    if ((Get-Item -LiteralPath $unrelated).Length -ne 0) { throw 'Expected untouched unrelated sentinel.' }
    if ([ProofHandles]::WaitForSingleObject($abandoned.leader, 0) -ne 258) {
        throw 'Abandoned fixture must be alive immediately before driver termination.'
    }
    $abandoned.process.Kill()
    if (!$abandoned.process.WaitForExit(5000) -or
        [ProofHandles]::WaitForSingleObject($abandoned.leader, 10000) -ne 0) {
        throw 'The independently held leader did not signal following abrupt driver termination.'
    }
    Write-Output 'PASS abrupt driver termination and independently held leader signaled'
    & $exe --check-restart $abandoned.launchId $active.launchId
    if ($LASTEXITCODE -ne 0) { throw "Restarted broker exited $LASTEXITCODE." }
    Test-StaleAndMissing $abandoned $active
    & $exe --check-restart $abandoned.launchId $active.launchId
    if ($LASTEXITCODE -ne 0) { throw "Restored records no longer classify correctly." }
    if ((Get-ProofSnapshot $abandoned) -cne $abandonedBefore) {
        throw 'Abandoned AppContainer folder or scoped fixture data changed identity or contents.'
    }
    Write-Output 'PASS abandoned OS AppContainer folder and fixture-created data retained identities and contents'
    if ((Get-ProofSnapshot $active) -cne $activeBefore -or
        [ProofHandles]::WaitForSingleObject($active.leader, 0) -ne 258 -or $active.process.HasExited) {
        throw 'Concurrent live lease or its data changed.'
    }
    if ([ProofHandles]::Identity($unrelated) -cne $unrelatedBefore -or
        [ProofHandles]::Identity($abandoned.otherProfile) -cne $unrelatedProfileBefore -or
        (Get-Item -LiteralPath $unrelated).Length -ne 0) {
        throw 'Unrelated data changed.'
    }
    Write-Output 'PASS concurrent fixture still running with original data and unrelated file retained'
    $active.process.StandardInput.WriteLine('CANCEL')
    $active.process.StandardInput.Flush()
    $null = Read-ProofLine $active.process '^CANCEL-PROFILE-REMOVED$'
    if (!$active.process.WaitForExit(5000) -or $active.process.ExitCode -ne 0 -or
        [ProofHandles]::WaitForSingleObject($active.leader, 0) -ne 0 -or
        (Test-Path -LiteralPath $active.container)) { throw 'Cancellation failed to drain the leader and remove its profile.' }
    Write-Output 'PASS normal cancel drained the held leader and removed its OS profile'
} finally {
    foreach ($lane in $lanes) {
        if (!$lane.process.HasExited) {
            $lane.process.Kill()
            $null = $lane.process.WaitForExit(5000)
        }
        $lane.leader.Dispose()
        $lane.process.Dispose()
    }
}
