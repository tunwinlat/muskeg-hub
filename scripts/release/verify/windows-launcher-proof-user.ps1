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
foreach ($mode in @('cancel', 'eof', 'abrupt')) {
    $started = [Diagnostics.ProcessStartInfo]::new($exe)
    $started.UseShellExecute = $false
    $started.CreateNoWindow = $true
    $started.RedirectStandardInput = $true
    $started.RedirectStandardOutput = $true
    $started.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($started)
    $leader = $null
    $leaf = $null
    try {
        $stderr = $process.StandardError.ReadToEndAsync()
        $entered = $process.StandardOutput.ReadLineAsync()
        if (!$entered.Wait(15000) -or $entered.Result -cne 'FIXTURE-ENTERED') {
            if ($process.HasExited) { throw "Fixture did not start ($mode), driver exit $($process.ExitCode): $($stderr.Result)" }
            throw "The launcher did not enter the fixture ($mode)."
        }
        $ready = $process.StandardOutput.ReadLineAsync()
        if (!$ready.Wait(15000) -or $ready.Result -cnotmatch '^READY ([1-9][0-9]*) ([1-9][0-9]*) ([01])([01])([01])([01])$') {
            if ($process.HasExited) { throw "Missing fixture proof ($mode), driver exit $($process.ExitCode): $($stderr.Result)" }
            throw "Timed out waiting for fixture proof ($mode)."
        }
        $leader = [ProofHandles]::Hold([uint32]$Matches[1], $fixture)
        $leaf = [ProofHandles]::Hold([uint32]$Matches[2], $fixture)
        Write-Output "Profile environment matches ($mode): LOCALAPPDATA=$($Matches[3]) USERPROFILE=$($Matches[4]) TEMP=$($Matches[5]) TMP=$($Matches[6])"
        if (($Matches[3] + $Matches[4] + $Matches[5] + $Matches[6]) -ne '1111') {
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
            $expected = if ($mode -eq 'eof') { 'EOF-PRIMARY-EXITED' } else { 'CANCEL-PRIMARY-EXITED' }
            if ($process.ExitCode -ne 0 -or $process.StandardOutput.ReadToEnd().Trim() -cne $expected) {
                throw "Cleanup was not acknowledged ($mode), driver exit $($process.ExitCode): $($stderr.Result)"
            }
        }
        if ([ProofHandles]::WaitForSingleObject($leader, 10000) -ne 0 -or
            [ProofHandles]::WaitForSingleObject($leaf, 10000) -ne 0) {
            throw "Both retained fixture processes must signal after $mode."
        }
        Write-Output "PASS $mode with scoped workspace/profile read-write, protected sibling and other-profile denial, and both verified process handles signaled"
    } finally {
        if (!$process.HasExited) { $process.Kill(); $null = $process.WaitForExit(5000) }
        if ($leader) { $leader.Dispose() }
        if ($leaf) { $leaf.Dispose() }
        $process.Dispose()
    }
}
if ($imageProofExit -ne 0) { throw 'Image admission proof failed.' }
if ($profileEnvironmentMismatch) { throw 'The admitted profile is writable, but some profile environment variables did not point to it.' }
