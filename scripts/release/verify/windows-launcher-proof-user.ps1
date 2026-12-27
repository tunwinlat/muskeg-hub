param(
    [Parameter(Mandatory)][string]$ProofDirectory,
    [Parameter(Mandatory)][string]$UserSid,
    [switch]$ExpectRefusal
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
$fixture = Join-Path $ProofDirectory 'proof-fixture.exe'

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

& $exe --image-refusals
$imageProofExit = $LASTEXITCODE
if ($imageProofExit -ne 0) { Write-Warning "Image admission proof failed with exit $imageProofExit." }

if ($ExpectRefusal) {
    $start = [Diagnostics.ProcessStartInfo]::new($exe)
    $start.ArgumentList.Add('--expect-refusal')
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (!$process.WaitForExit(30000)) { throw 'Suspended launcher refusal timed out.' }
        if ($process.ExitCode -ne 0 -or $stdout.Result.Trim() -cne 'PASS suspended launcher refused resume pending effective LPAC proof and cleaned the profiles') {
            throw "Unexpected refusal (exit $($process.ExitCode)): $($stderr.Result)"
        }
        Write-Output $stdout.Result.Trim()
    } finally {
        if (!$process.HasExited) { $process.Kill(); $null = $process.WaitForExit(5000) }
        $process.Dispose()
    }
    if ($imageProofExit -ne 0) { throw 'Image admission proof failed.' }
    return
}

$profileEnvironmentMismatch = $false
$processPolicyMismatch = $false
$laneFailures = [Collections.Generic.List[string]]::new()
foreach ($mode in @('tree-refusal', 'cancel', 'eof', 'abrupt', 'single-refusal')) {
    $started = [Diagnostics.ProcessStartInfo]::new($exe)
    $started.UseShellExecute = $false
    $started.CreateNoWindow = $true
    $started.RedirectStandardInput = $true
    $started.RedirectStandardOutput = $true
    $started.RedirectStandardError = $true
    if ($mode -eq 'tree-refusal') { $started.ArgumentList.Add('--tree') }
    elseif ($mode -ne 'single-refusal') { $started.ArgumentList.Add('--leader-only') }
    $process = [Diagnostics.Process]::Start($started)
    $leader = $null
    $leaf = $null
    try {
        $stderr = $process.StandardError.ReadToEndAsync()
        $launched = $process.StandardOutput.ReadLineAsync()
        if (!$launched.Wait(8000) -or $launched.Result -cne 'LAUNCHED') {
            if ($process.HasExited) { throw "Launch did not return ($mode), driver exit $($process.ExitCode): $($stderr.Result)" }
            throw "Timed out at launcher return ($mode)."
        }
        $direct = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($process.Id) AND Name='proof-fixture.exe'")
        if ($direct.Count -ne 1) { throw "Expected one direct fixture process after launch ($mode)." }
        $leaderPid = [uint32]$direct[0].ProcessId
        $leader = [ProofHandles]::Hold($leaderPid, $fixture)
        Write-Output "Early snapshot ($mode): direct fixture image verified and held handle live."
        $raw = $process.StandardOutput.ReadLineAsync()
        if (!$raw.Wait(25000) -or $raw.Result -cne "FIXTURE-RAW-ENTRY") {
            if ($process.WaitForExit(2000)) { throw "No raw PE entry ($mode), driver exit $($process.ExitCode): $($stderr.Result)" }
            throw "Timed out waiting for raw PE entry ($mode)."
        }
        Write-Output "Raw PE entry before CRT initialization ($mode): observed."
        $entered = $process.StandardOutput.ReadLineAsync()
        if (!$entered.Wait(25000) -or $entered.Result -cne 'FIXTURE-ENTERED') {
            if ($process.WaitForExit(2000)) { throw "Fixture did not start ($mode), driver exit $($process.ExitCode): $($stderr.Result)" }
            throw "The launcher did not enter the fixture ($mode)."
        }
        $ready = $process.StandardOutput.ReadLineAsync()
        if (!$ready.Wait(25000) -or $ready.Result -cnotmatch '^READY ([1-9][0-9]*) ([0-9]+) ([01]{5}) ([01]{4}) ([0-9]+) ([0-9]+) ([0-9]+) ([0-9]+) ([0-9]+) ([01]) ([01])$') {
            if ($process.WaitForExit(2000)) { throw "Missing fixture proof ($mode), driver exit $($process.ExitCode): $($stderr.Result)" }
            throw "Timed out waiting for fixture proof ($mode)."
        }
        if ([uint32]$Matches[1] -ne $leaderPid) { throw "Fixture readiness PID mismatch ($mode)." }
        if ($Matches[2] -ne '0') { $leaf = [ProofHandles]::Hold([uint32]$Matches[2], $fixture) }
        if ($mode.EndsWith('-refusal') -and !$leaf) {
            Write-Output "Descendant refused: CreateProcessW=$($Matches[5]) FILE_EXECUTE=$($Matches[6]) FILE_TRAVERSE=$($Matches[7])"
        }
        Write-Output "Profile ($mode): mapping LOCALAPPDATA/USERPROFILE/TEMP/TMP/API=$($Matches[3]); round trips LOCALAPPDATA/TEMP/TMP/API=$($Matches[4]); GetTempPath2=$($Matches[10])"
        Write-Output "Job ($mode): query error=$($Matches[8]); active process limit=$($Matches[9]); child mitigation=$($Matches[11])"
        $expectedPolicy = if ($mode -eq 'tree-refusal') { '00' } else { '11' }
        if ($Matches[8] -ne '0' -or ($Matches[9] + $Matches[11]) -ne $expectedPolicy -or
            ($mode.EndsWith('-refusal') -and ($leaf -or $Matches[5] -eq '0'))) {
            $processPolicyMismatch = $true
        }
        if ($Matches[3] -ne "11111" -or $Matches[4] -ne "1111") {
            $profileEnvironmentMismatch = $true
        }
        if ($mode -eq 'abrupt') { $process.Kill() }
        elseif ($mode -eq 'eof') { $process.StandardInput.Close() }
        else {
            $process.StandardInput.NewLine = "`n"
            $process.StandardInput.WriteLine('CANCEL')
            $process.StandardInput.Flush()
        }
        if (!$process.WaitForExit(15000)) { throw "Launcher driver did not exit ($mode)." }
        if ($mode -ne 'abrupt') {
            $expected = if ($mode -eq 'eof') { 'EOF-PROFILE-REMOVED' } elseif ($mode -eq 'tree-refusal') { 'TREE-PROFILE-QUARANTINED' } else { 'CANCEL-PROFILE-REMOVED' }
            if ($process.ExitCode -ne 0 -or $process.StandardOutput.ReadToEnd().Trim() -cne $expected) {
                throw "Cleanup was not acknowledged ($mode), driver exit $($process.ExitCode): $($stderr.Result)"
            }
            Write-Output $expected
        }
        if ([ProofHandles]::WaitForSingleObject($leader, 10000) -ne 0 -or
            ($leaf -and [ProofHandles]::WaitForSingleObject($leaf, 10000) -ne 0)) {
            throw "All held fixture processes must signal after $mode."
        }
        $held = if ($leaf) { 'leader and descendant signaled' } else { 'leader signaled' }
        Write-Output "PASS $mode with scoped workspace/profile read-write, protected sibling and other-profile denial, and $held"
    } catch {
        $laneFailures.Add($mode)
        Write-Warning "Lane $mode failed. $($_.Exception.Message)"
        if ($leader -and $process.HasExited) {
            $heldResult = [ProofHandles]::WaitForSingleObject($leader, 5000)
            Write-Output "Readiness failure ($mode): held leader wait after driver exit=$heldResult (zero is signaled)."
        }
    } finally {
        if (!$process.HasExited) { $process.Kill(); $null = $process.WaitForExit(5000) }
        if ($leader) { $leader.Dispose() }
        if ($leaf) { $leaf.Dispose() }
        $process.Dispose()
    }
}
if ($imageProofExit -ne 0) { throw 'Image admission proof failed.' }
if ($laneFailures.Count) { throw "Failed lanes $($laneFailures -join ', ')." }
if ($profileEnvironmentMismatch) { throw 'AppContainer profile mapping or effective path round trip failed.' }
if ($processPolicyMismatch) { throw 'Observed process policy or refusal did not match its lane.' }
