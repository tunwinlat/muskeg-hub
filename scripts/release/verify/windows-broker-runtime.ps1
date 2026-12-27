param(
    [Parameter(Mandatory)][string]$Broker,
    [Parameter(Mandatory)][string]$ExpectedUserSid,
    [switch]$SessionZeroOnly,
    [switch]$OversizedOnly,
    [switch]$ProtectedLaunchDeniedOnly
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($identity.User.Value -ne $ExpectedUserSid -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Broker QA must run as the disposable standard Windows user.'
}
$sessionId = (Get-Process -Id $PID).SessionId
if ($SessionZeroOnly) {
    if ($sessionId -ne 0) { throw 'The scheduled refusal check must run in session zero.' }
    $start = [Diagnostics.ProcessStartInfo]::new($Broker)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        if (-not $process.WaitForExit(5000) -or $process.ExitCode -ne 10 -or $process.StandardOutput.ReadToEnd()) {
            throw 'The broker did not refuse the session-zero standard-user caller.'
        }
    } finally {
        if (-not $process.HasExited) {
            $process.Kill()
            $null = $process.WaitForExit(5000)
        }
        $process.Dispose()
    }
    exit 0
}
if ($sessionId -eq 0) { throw 'Broker QA requires an interactive Windows session.' }
# Start-Process with credentials can preserve the caller's environment,
# including its known-folder paths. Use the loaded profile for this token SID.
$profileKey = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\$ExpectedUserSid"
$profile = Get-ItemPropertyValue -LiteralPath $profileKey -Name ProfileImagePath
$profile = [Environment]::ExpandEnvironmentVariables($profile)
if (-not [IO.Path]::IsPathFullyQualified($profile) -or -not (Test-Path -LiteralPath $profile -PathType Container)) {
    throw "The disposable user profile is unavailable."
}
$env:USERPROFILE = $profile
$env:HOME = $profile
$env:APPDATA = Join-Path $profile "AppData\Roaming"
$env:LOCALAPPDATA = Join-Path $profile "AppData\Local"
$env:TEMP = (New-Item -ItemType Directory -Force -Path (Join-Path $env:LOCALAPPDATA "BrokerQA")).FullName
$env:TMP = $env:TEMP
$env:TMPDIR = $env:TEMP
Write-Output "Verified disposable standard user and loaded profile."

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class BrokerProcessProof {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint creation, uint flags, IntPtr templateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeWaitHandle OpenProcess(uint access, bool inherit, uint pid);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool QueryFullProcessImageName(SafeWaitHandle process, uint flags, StringBuilder path, ref int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(SafeWaitHandle process, uint milliseconds);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(SafeWaitHandle process, uint access, out SafeAccessTokenHandle token);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(SafeAccessTokenHandle token, int information, out int value, int size, out int written);

    public static void RequireDenied(string path, uint access) {
        const uint shareAll = 7;
        const uint openExisting = 3;
        const uint openDirectoryOrReparsePoint = 0x02200000;
        using (var handle = CreateFile(path, access, shareAll, IntPtr.Zero, openExisting,
                   openDirectoryOrReparsePoint, IntPtr.Zero)) {
            if (!handle.IsInvalid)
                throw new InvalidOperationException("Unexpected access to protected fixture: " + path + " mask " + access);
            if (Marshal.GetLastWin32Error() != 5)
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }

    public static SafeWaitHandle HoldFixture(uint pid, string expectedPath) {
        // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
        var process = OpenProcess(0x00101000, false, pid);
        if (process.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var image = new StringBuilder(32768);
            int length = image.Capacity;
            if (!QueryFullProcessImageName(process, 0, image, ref length))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (!String.Equals(image.ToString(), expectedPath, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("Unexpected fixture image.");
            const int TokenIsAppContainer = 29;
            SafeAccessTokenHandle token;
            if (!OpenProcessToken(process, 0x0008, out token))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            using (token) {
                int appContainer;
                int written;
                if (!GetTokenInformation(token, TokenIsAppContainer, out appContainer, sizeof(int), out written))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                if (appContainer != 1)
                    throw new InvalidOperationException("Fixture is outside AppContainer.");
            }
            if (WaitForSingleObject(process, 0) != 0x102)
                throw new InvalidOperationException("Fixture was not alive before the test action.");
            return process;
        } catch {
            process.Dispose();
            throw;
        }
    }

    public static void RequireExited(SafeWaitHandle process, uint milliseconds, string label) {
        uint state = WaitForSingleObject(process, milliseconds);
        if (state != 0)
            throw new InvalidOperationException(label + " did not exit; wait result " + state);
    }
}
'@

$programFiles = [Environment]::GetFolderPath('ProgramFiles')
foreach ($path in @($Broker, $PSCommandPath)) {
    $item = Get-Item -LiteralPath $path
    do {
        if ($item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw 'A protected fixture path contains a reparse point.'
        }
        # Write data/add file, append data/add directory, write EA and attributes,
        # DELETE, WRITE_DAC and WRITE_OWNER. Check each right independently.
        foreach ($access in @(0x2, 0x4, 0x10, 0x100, 0x10000, 0x40000, 0x80000)) {
            [BrokerProcessProof]::RequireDenied($item.FullName, $access)
        }
        if ($item -is [IO.DirectoryInfo]) {
            [BrokerProcessProof]::RequireDenied($item.FullName, 0x40) # FILE_DELETE_CHILD
            $item = $item.Parent
        } else {
            $item = $item.Directory
        }
    } until ($item.FullName -eq $programFiles)
    # A parent can otherwise authorize deletion even if the child denies DELETE.
    [BrokerProcessProof]::RequireDenied($programFiles, 0x40)
}
Write-Output 'PASS standard user denied write, ACL changes and replacement on fixture paths'

if ($ProtectedLaunchDeniedOnly) {
    $start = [Diagnostics.ProcessStartInfo]::new($Broker)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($start)
    try {
        if (-not $process.WaitForExit(15000)) { throw 'Protected fixture launch did not exit.' }
        $stderr = $process.StandardError.ReadToEnd()
        if ($process.ExitCode -ne 13 -or $process.StandardOutput.ReadToEnd() -or
            $stderr -notmatch 'CreateProcessW failed \(5\)' -or $stderr -match 'cleanup failed|cleanup incomplete') {
            throw "The restricted AppContainer image failed at an unexpected stage (code $($process.ExitCode))."
        }
        Write-Output 'PASS AppContainer image access denied at process creation and broker cleaned up'
    } finally {
        if (-not $process.HasExited) {
            $process.Kill()
            $null = $process.WaitForExit(5000)
        }
        $process.Dispose()
    }
    exit 0
}

$refusals = @(
    @{ Argument = '--fixture-leader'; Code = 15; Label = 'direct leader invocation' },
    @{ Argument = '--fixture-leaf'; Code = 15; Label = 'direct leaf invocation' }
)
foreach ($refusal in $refusals) {
    $start = [Diagnostics.ProcessStartInfo]::new($Broker)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.ArgumentList.Add($refusal.Argument)
    $process = [Diagnostics.Process]::Start($start)
    try {
        if (-not $process.WaitForExit(5000) -or $process.ExitCode -ne $refusal.Code) {
            throw "Expected refusal failed: $($refusal.Label)"
        }
        Write-Output "PASS refused $($refusal.Label)"
    } finally {
        if (-not $process.HasExited) {
            $process.Kill()
            $null = $process.WaitForExit(5000)
        }
        $process.Dispose()
    }
}

function Read-ControlLine([Diagnostics.Process]$Process) {
    $Process.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(15)).GetAwaiter().GetResult()
}

$cases = if ($OversizedOnly) { @('oversized') } else { @('cancel', 'kill', 'eof', 'malformed', 'oversized', 'partial-timeout') }
foreach ($case in $cases) {
    $start = [Diagnostics.ProcessStartInfo]::new($Broker)
    $start.WorkingDirectory = Split-Path -Parent $Broker
    $start.UseShellExecute = $false
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.StandardInputEncoding = [Text.Encoding]::ASCII
    $start.StandardOutputEncoding = [Text.Encoding]::ASCII
    $start.CreateNoWindow = $true
    $process = [Diagnostics.Process]::Start($start)
    # The native control stream is ASCII with LF delimiters.
    $process.StandardInput.NewLine = [string][char]10
    $leader = $null
    $descendant = $null
    try {
        $ready = Read-ControlLine $process
        if ($ready -cnotmatch '^READY ([1-9][0-9]{0,9}) ([1-9][0-9]{0,9})$') {
            throw "Broker failed to report both fixture processes in the $case case."
        }
        $leaderId = [uint32]$Matches[1]
        $descendantId = [uint32]$Matches[2]
        if ($leaderId -eq $descendantId -or $leaderId -eq $process.Id -or $descendantId -eq $process.Id) {
            throw 'Broker reported duplicate process identities.'
        }
        $leader = [BrokerProcessProof]::HoldFixture($leaderId, $Broker)
        $descendant = [BrokerProcessProof]::HoldFixture($descendantId, $Broker)

        $deadlineMs = 5000
        switch ($case) {
            cancel {
                $process.StandardInput.WriteLine('CANCEL')
                if ((Read-ControlLine $process) -cne 'CANCELLED') { throw 'Cancellation acknowledgement missing.' }
                $deadlineMs = 0
            }
            kill { $process.Kill() }
            eof { $process.StandardInput.Close() }
            malformed { $process.StandardInput.WriteLine('INVALID') }
            oversized {
                # Flush exactly one byte beyond the read limit without a delimiter.
                # An accepted command or a parser waiting for LF both fail this check.
                $process.StandardInput.Write('CANCEL01234567890')
                $process.StandardInput.Flush()
                if (-not $process.WaitForExit(5000)) { throw 'Oversized control frame was not refused promptly.' }
            }
            partial-timeout {
                # Leave stdin open after an incomplete valid prefix. The
                # control deadline, rather than EOF, must close the tree.
                $timer = [Diagnostics.Stopwatch]::StartNew()
                $process.StandardInput.Write('CANC')
                $process.StandardInput.Flush()
                if (-not $process.WaitForExit(55000) -or $timer.Elapsed.TotalSeconds -lt 38) {
                    throw 'The partial command did not expire within the control timeout window.'
                }
            }
        }
        [BrokerProcessProof]::RequireExited($leader, $deadlineMs, "$case leader")
        [BrokerProcessProof]::RequireExited($descendant, $deadlineMs, "$case descendant")
        if (-not $process.WaitForExit(5000)) { throw "Broker remained running after $case." }
        if ($null -ne (Read-ControlLine $process)) { throw "Broker emitted unexpected control output after $case." }
        if ($case -eq 'cancel' -and $process.ExitCode -ne 0) { throw 'Cancellation exited with an error.' }
        if ($case -in @('malformed', 'oversized', 'partial-timeout') -and $process.ExitCode -eq 0) {
            throw "Invalid command was accepted in $case."
        }
        Write-Output "PASS $case held leader and descendant handles signaled"
    } finally {
        if (-not $process.HasExited) {
            $process.Kill()
            $null = $process.WaitForExit(5000)
        }
        if ($descendant) { $descendant.Dispose() }
        if ($leader) { $leader.Dispose() }
        $process.Dispose()
    }
}
