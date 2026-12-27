param(
    [Parameter(Mandatory)][string]$Broker,
    [Parameter(Mandatory)][string]$ExpectedUserSid
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ((Get-Process -Id $PID).SessionId -eq 0) { throw "Broker QA requires an interactive Windows session." }
if ($identity.User.Value -ne $ExpectedUserSid -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Broker QA must run as the disposable standard Windows user.'
}
$localData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
if (-not $localData) { throw "The disposable user profile is unavailable." }
$env:LOCALAPPDATA = $localData
$env:TEMP = (New-Item -ItemType Directory -Force -Path (Join-Path $localData "BrokerQA")).FullName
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

    public static void RequireExited(SafeWaitHandle process, uint milliseconds) {
        uint state = WaitForSingleObject(process, milliseconds);
        if (state != 0)
            throw new InvalidOperationException("Held fixture process did not exit; wait result " + state);
    }
}
'@

function Read-ControlLine([Diagnostics.Process]$Process) {
    $Process.StandardOutput.ReadLineAsync().WaitAsync([TimeSpan]::FromSeconds(15)).GetAwaiter().GetResult()
}

foreach ($case in @('cancel', 'kill', 'eof', 'malformed')) {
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
        }
        [BrokerProcessProof]::RequireExited($leader, $deadlineMs)
        [BrokerProcessProof]::RequireExited($descendant, $deadlineMs)
        if (-not $process.WaitForExit(5000)) { throw "Broker remained running after $case." }
        if ($null -ne (Read-ControlLine $process)) { throw "Broker emitted unexpected control output after $case." }
        if ($case -eq 'cancel' -and $process.ExitCode -ne 0) { throw 'Cancellation exited with an error.' }
        if ($case -eq 'malformed' -and $process.ExitCode -eq 0) { throw 'Malformed command was accepted.' }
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
