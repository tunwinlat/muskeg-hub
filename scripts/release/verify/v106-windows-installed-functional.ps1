# Separate hosted rehearsal; the Windows Candidate runner owns qualification.
[CmdletBinding(DefaultParameterSetName='Hosted')]
param(
    [Parameter(Mandatory, ParameterSetName='Hosted')][string]$AssetDir,
    [Parameter(Mandatory, ParameterSetName='Hosted')][string]$Binding,
    [Parameter(Mandatory, ParameterSetName='Hosted')][string]$EvidenceDir,
    [Parameter(Mandatory, ParameterSetName='Child')][string]$ChildSettings
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-PlainPath([string]$Path, [switch]$Directory) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer -ne $Directory.IsPresent) {
        throw 'Unexpected staged file type.'
    }
    $item.FullName
}

function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath (Get-PlainPath $Path) -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-SanitizedFailure([Exception]$Exception) {
    for ($depth = 0; $depth -lt 4 -and $Exception.InnerException -and
        ($Exception -is [Management.Automation.MethodInvocationException] -or
         $Exception -is [Reflection.TargetInvocationException]); $depth++) {
        $Exception = $Exception.InnerException
    }
    if ($Exception -is [Microsoft.Management.Infrastructure.CimException]) {
        return @{ exceptionKind='cim'; failureCode=[int]$Exception.HResult; cimStatus=[int]$Exception.NativeErrorCode }
    }
    if ($Exception -is [ComponentModel.Win32Exception]) {
        return @{ exceptionKind='win32'; failureCode=[int]$Exception.HResult; windowsErrorCode=[int]$Exception.NativeErrorCode }
    }
    $kind = if ($Exception -is [Security.SecurityException]) { 'security' }
        elseif ($Exception -is [UnauthorizedAccessException]) { 'access' }
        elseif ($Exception -is [IO.IOException]) { 'io' }
        elseif ($Exception -is [ArgumentException]) { 'argument' }
        elseif ($Exception -is [InvalidOperationException]) { 'invalid-operation' }
        elseif ($Exception -is [Management.Automation.RuntimeException]) { 'powershell' }
        else { 'other' }
    $failure = @{ exceptionKind=$kind }
    if ($kind -cne 'other') { $failure.failureCode = [int]$Exception.HResult }
    return $failure
}

function Read-ReleaseBinding([string]$File, [string]$Assets, [string]$InventoryFile) {
    $build = Get-Content -LiteralPath (Get-PlainPath $File) -Raw | ConvertFrom-Json
    if ($build.schema -cne 'v106-windows-functional-release/v1' -or
        $build.releaseRunId -cne '53285962977' -or $build.releaseRunAttempt -ne 1 -or
        $build.releaseSourceSha -cne '41649831567615cfe1b25de3c7fc5751738d3b97' -or
        $build.artifactId -cne '18461307804' -or $build.harnessSha -cnotmatch '\A[a-f0-9]{40}\z' -or
        $build.archiveDigest -cne 'sha256:e6cb6b799ab19a88dfb5737ea0b661865a99df73930a2d8899174aa8f2b7e4ef') {
        throw 'Invalid Release binding.'
    }
    foreach ($digest in @($build.sumsSha256, $build.windowsSha256, $build.linuxSha256, $build.webRangesSha256)) {
        if ($digest -cnotmatch '\A[a-f0-9]{64}\z') { throw 'Invalid pinned asset digest.' }
    }
    $inventory = @(Get-Content -LiteralPath (Get-PlainPath $InventoryFile) | Sort-Object -CaseSensitive)
    $names = @(Get-ChildItem -LiteralPath (Get-PlainPath $Assets -Directory) -Force | ForEach-Object Name | Sort-Object -CaseSensitive)
    if ($inventory.Count -ne 6 -or ($inventory -join ',') -cne ($names -join ',')) { throw 'Unexpected six-asset inventory.' }
    $sums = Join-Path $Assets 'SHA256SUMS'
    if ((Get-Sha256 $sums) -cne $build.sumsSha256) { throw 'Checksum manifest digest mismatch.' }
    $seen = @{}
    foreach ($line in Get-Content -LiteralPath $sums) {
        if ($line -cnotmatch '\A([a-f0-9]{64})  ([A-Za-z0-9_.-]+)\z') { throw 'Malformed checksum manifest.' }
        $name = $Matches[2]
        $hash = $Matches[1]
        if ($name -ceq 'SHA256SUMS' -or $name -cnotin $inventory -or $seen.ContainsKey($name) -or
            (Get-Sha256 (Join-Path $Assets $name)) -cne $hash) { throw 'Unexpected checksum entry or digest.' }
        $seen.Add($name, $hash)
    }
    if ($seen.Count -ne 5 -or $seen['Muskeg-Hub-x64.exe'] -cne $build.windowsSha256 -or
        $seen['Muskeg-Hub-x86_64.AppImage'] -cne $build.linuxSha256) { throw 'Incomplete payload binding.' }
    return $build | Select-Object schema,harnessSha,releaseRunId,releaseRunAttempt,releaseSourceSha,
        artifactId,archiveDigest,sumsSha256,windowsSha256,linuxSha256,webRangesSha256
}

function Import-NativeWitness {
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
public static class V106Functional {
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool OpenProcessToken(IntPtr p,uint a,out SafeAccessTokenHandle t);
    [DllImport("advapi32.dll",SetLastError=true)] static extern bool GetTokenInformation(SafeAccessTokenHandle t,int c,out int v,int s,out int n);
    [DllImport("kernel32.dll",SetLastError=true)] static extern SafeFileHandle CreateJobObject(IntPtr a,IntPtr n);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(SafeFileHandle h,int c,ref Limits l,int n);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(SafeFileHandle h,IntPtr p);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool TerminateJobObject(SafeFileHandle h,uint e);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool QueryInformationJobObject(SafeFileHandle h,int c,out Accounting a,int n,IntPtr r);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int process);
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long User, Kernel, PeriodUser, PeriodKernel;
        public uint Faults, Total, Active, Terminated;
    }
    [StructLayout(LayoutKind.Sequential)] struct Basic {
        public long PerProcess, PerJob;
        public uint Flags;
        public UIntPtr Min, Max;
        public uint Active;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public Basic Basic;
        public ulong Reads, Writes, Other, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    static Win32Exception Failure() { return new Win32Exception(Marshal.GetLastWin32Error()); }
    static int TokenValue(SafeAccessTokenHandle token,int kind) {
        if (!GetTokenInformation(token,kind,out int value,4,out int length) || length != 4) throw Failure();
        return value;
    }
    public static bool Standard(Process process,string sid) {
        // WindowsPrincipal.IsInRole duplicates primary tokens for its membership query.
        const uint TokenQuery = 0x0008, TokenDuplicate = 0x0002;
        if (!OpenProcessToken(process.Handle,TokenQuery | TokenDuplicate,out var token)) throw Failure();
        using (token) using (var identity = new WindowsIdentity(token.DangerousGetHandle())) {
            var admin = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null);
            return identity.User.Value == sid && !identity.Groups.Contains(admin) &&
                !new WindowsPrincipal(identity).IsInRole(admin) && TokenValue(token,18) == 1 && TokenValue(token,20) == 0;
        }
    }
    public static bool OwnsForeground(string sid) {
        if (!Environment.UserInteractive) return false;
        var window = GetForegroundWindow();
        if (window == IntPtr.Zero || GetWindowThreadProcessId(window,out int owner) == 0) return false;
        try {
            using (var foreground = Process.GetProcessById(owner))
            using (var self = Process.GetCurrentProcess())
                return self.SessionId != 0 && foreground.SessionId == self.SessionId && Standard(foreground,sid);
        } catch (Win32Exception) { return false; }
          catch (ArgumentException) { return false; }
          catch (InvalidOperationException) { return false; }
    }
    public static SafeFileHandle Contain(Process p) {
        var job = CreateJobObject(IntPtr.Zero,IntPtr.Zero);
        try {
            var limits = new Limits();
            limits.Basic.Flags = 0x2000; // Kill on close. Descendants cannot break away.
            if (job.IsInvalid || !SetInformationJobObject(job,9,ref limits,Marshal.SizeOf<Limits>()) ||
                !AssignProcessToJobObject(job,p.Handle)) throw Failure();
            return job;
        } catch { job.Dispose(); throw; }
    }
    public static void Retire(SafeFileHandle job) {
        if (!TerminateJobObject(job,1)) throw Failure();
        var clock = Stopwatch.StartNew();
        do {
            if (!QueryInformationJobObject(job,1,out var a,Marshal.SizeOf<Accounting>(),IntPtr.Zero)) throw Failure();
            if (a.Active == 0) return;
            System.Threading.Thread.Sleep(100);
        } while (clock.ElapsedMilliseconds < 10000);
        throw new InvalidOperationException("Owned job did not drain");
    }
}
'@
}

$script:CanaryOutcomes = @('connected','access-denied','timed-out','refused','unreachable',
    'socket-error','unexpected-error','not-run','address-unavailable','dns-timeout','dns-error','no-ipv4',
    'outside-publisher-range','local-interface-collision','local-interface-query-error','publisher-metadata-invalid')

function Test-Canary([Net.IPAddress]$Address, [int]$Port, [ref]$Outcome) {
    $Outcome.Value = 'unexpected-error'
    $client = $null
    $timeout = $null
    try {
        $client = [Net.Sockets.TcpClient]::new($Address.AddressFamily)
        $timeout = [Threading.CancellationTokenSource]::new(1500)
        $null = $client.ConnectAsync($Address,$Port,$timeout.Token).AsTask().GetAwaiter().GetResult()
        $Outcome.Value = 'connected'
        return $true
    } catch {
        $errorType = $_.Exception.GetBaseException()
        $Outcome.Value = if ($errorType -is [OperationCanceledException]) { 'timed-out' }
            elseif ($errorType -is [Net.Sockets.SocketException]) {
                switch ($errorType.SocketErrorCode) {
                    'AccessDenied' { 'access-denied' }
                    'TimedOut' { 'timed-out' }
                    'ConnectionRefused' { 'refused' }
                    { $_ -in @('HostUnreachable','NetworkUnreachable','NetworkDown') } { 'unreachable' }
                    default { 'socket-error' }
                }
            } else { 'unexpected-error' }
        return $false
    } finally {
        if ($timeout) { $timeout.Dispose() }
        if ($client) { $client.Dispose() }
    }
}

$script:SpecialNetworks = @('0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8',
    '169.254.0.0/16','172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16',
    '198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/4','240.0.0.0/4') |
    ForEach-Object { [Net.IPNetwork]::Parse($_) }

function Test-PublicIPv4([Net.IPAddress]$Address) {
    if (-not $Address -or $Address.AddressFamily -ne 'InterNetwork') { return $false }
    foreach ($special in $script:SpecialNetworks) {
        if ($special.Contains($Address)) { return $false }
    }
    return $true
}

function Read-PublisherNetworks([string]$BindingPath, [string]$ExpectedHash) {
    $file = Get-PlainPath (Join-Path (Split-Path $BindingPath -Parent) 'v106-github-web-ipv4.json')
    if ((Get-Item -LiteralPath $file).Length -gt 16384 -or (Get-Sha256 $file) -cne $ExpectedHash) {
        throw 'Publisher range metadata is oversized or differs from the bound snapshot.'
    }
    $items = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($file)) -NoEnumerate
    if ($items -isnot [array] -or $items.Count -notin (1..256)) { throw 'Invalid publisher range count.' }
    foreach ($item in $items) {
        if ($item -isnot [string] -or $item -cnotmatch '\A(?:[0-9]{1,3}\.){3}[0-9]{1,3}/(?:1[6-9]|2[0-9]|3[0-2])\z') {
            throw 'Invalid publisher IPv4 CIDR.'
        }
        $network = [Net.IPNetwork]::Parse($item)
        if ($item -cne $network.ToString() -or -not (Test-PublicIPv4 $network.BaseAddress)) {
            throw 'Noncanonical or special-use publisher CIDR.'
        }
        foreach ($special in $script:SpecialNetworks) {
            if ($network.Contains($special.BaseAddress)) { throw 'Publisher CIDR overlaps special-use IPv4.' }
        }
        $network
    }
}

function Resolve-OffHostCanary([Net.IPNetwork[]]$Networks, [ref]$Outcome) {
    $Outcome.Value = 'dns-error'
    $timeout = [Threading.CancellationTokenSource]::new(5000)
    try {
        $task = [Net.Dns]::GetHostAddressesAsync('github.com',[Net.Sockets.AddressFamily]::InterNetwork,$timeout.Token)
        $addresses = @($task.GetAwaiter().GetResult())
    } catch {
        if ($_.Exception.GetBaseException() -is [OperationCanceledException]) { $Outcome.Value = 'dns-timeout' }
        return
    } finally { $timeout.Dispose() }
    $Outcome.Value = 'no-ipv4'
    $ipv4 = @($addresses | Where-Object AddressFamily -EQ 'InterNetwork')
    if (-not $ipv4.Count) { return }
    $Outcome.Value = 'local-interface-query-error'
    try { $local = @(Get-NetIPAddress -AddressFamily IPv4 | ForEach-Object IPAddress) }
    catch { return }
    $Outcome.Value = 'outside-publisher-range'
    foreach ($address in $ipv4) {
        if (-not (Test-PublicIPv4 $address)) { continue }
        foreach ($network in $Networks) {
            if (-not $network.Contains($address)) { continue }
            if ($address.ToString() -in $local) { $Outcome.Value = 'local-interface-collision'; break }
            $Outcome.Value = 'selected'
            return $address
        }
    }
}

function Get-CanaryPair([int]$LoopbackPort, [Net.IPAddress]$OffHost, [string]$OffHostUnavailable) {
    $localOutcome = 'not-run'
    $externalOutcome = $OffHostUnavailable
    $localConnected = Test-Canary ([Net.IPAddress]::Loopback) $LoopbackPort ([ref]$localOutcome)
    $externalConnected = $false
    if (Test-PublicIPv4 $OffHost) {
        $externalConnected = Test-Canary $OffHost 443 ([ref]$externalOutcome)
    }
    return @{ loopback=$localOutcome; offHost=$externalOutcome
        loopbackConnected=$localConnected; offHostConnected=$externalConnected }
}

function Invoke-Child($Config) {
    $receipt = [ordered]@{ phase='profile'; token=$false; canaries=$null; desktop=$false }
    $work = Get-PlainPath $Config.work -Directory
    try {
        $wait = [DateTime]::UtcNow.AddSeconds(30)
        while (-not (Test-Path -LiteralPath $Config.gate)) {
            if ([DateTime]::UtcNow -ge $wait) { throw 'No authorization from staging parent.' }
            Start-Sleep -Milliseconds 100
        }
        $temp = (New-Item -ItemType Directory -Path (Join-Path $work 'temp')).FullName
        $env:TEMP = $temp
        $env:TMP = $temp
        Import-NativeWitness
        if (-not [V106Functional]::Standard([Diagnostics.Process]::GetCurrentProcess(),$Config.sid)) {
            throw 'Disposable token verification failed.'
        }
        $receipt.token = $true
        $receipt.desktop = [V106Functional]::OwnsForeground($Config.sid)
        $profile = Get-PlainPath ([Environment]::GetFolderPath('UserProfile')) -Directory
        $roaming = [Environment]::GetFolderPath('ApplicationData')
        $local = [Environment]::GetFolderPath('LocalApplicationData')
        if ($profile -ine $Config.profile -or $roaming -ine (Join-Path $profile 'AppData\Roaming') -or
            $local -ine (Join-Path $profile 'AppData\Local')) { throw 'Disposable profile resolution failed.' }
        foreach ($name in @('.craft-agent','.codex','.claude','.muse','.antigravity','.gemini','.gitconfig','.ssh')) {
            if (Test-Path -LiteralPath (Join-Path $profile $name)) { throw 'Unexpected existing state in fresh profile.' }
        }
        $env:USERPROFILE = $profile
        $env:APPDATA = $roaming
        $env:LOCALAPPDATA = $local
        $env:USERNAME = $Config.user
        $env:USERDOMAIN = [Environment]::MachineName
        $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
        $env:MUSKEG_DISABLE_UPDATES = '1'
        $env:HOME = (New-Item -ItemType Directory -Path (Join-Path $work 'home')).FullName
        $env:CRAFT_CONFIG_DIR = Join-Path $work 'config'
        $receipt.phase = 'scoped-canary'
        $offHost = $null
        $endpoint = Join-Path $PSScriptRoot 'off-host-canary-ip'
        if (Test-Path -LiteralPath $endpoint -PathType Leaf) {
            try { $offHost = [Net.IPAddress]::Parse([IO.File]::ReadAllText((Get-PlainPath $endpoint))) }
            catch { $offHost = $null }
        }
        $receipt.canaries = Get-CanaryPair $Config.loopbackPort $offHost $Config.offHostUnavailable
    } catch {
        Write-Warning ('Standard-user preflight stopped at ' + $receipt.phase + '.')
    } finally {
        $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $work 'child-result.json')
    }
}

if (-not $IsWindows) { throw 'Hosted functional smoke requires x64 Windows.' }
if ($ChildSettings) {
    Invoke-Child (Get-Content -LiteralPath (Get-PlainPath $ChildSettings) -Raw | ConvertFrom-Json)
    return
}
$principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or
    [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64' -or
    -not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Expected GitHub-hosted x64 staging parent.'
}
if (Test-Path -LiteralPath $EvidenceDir) { throw 'Evidence directory must be fresh.' }
$os = Get-CimInstance Win32_OperatingSystem -OperationTimeoutSec 15
if ($os.ProductType -ne 3) { throw 'Expected a Windows Server runner.' }
$evidence = (New-Item -ItemType Directory -Path $EvidenceDir).FullName
$result = [ordered]@{
    schema='v106-windows-installed-functional/v1'; status='failed'; phase='release-binding'; evidenceClass='hosted-functional-only'
    os=@{productType=[int]$os.ProductType;build=[int]$os.BuildNumber;architecture='x64'}
    build=$null; standardUserToken=$false; network='unavailable'; cdp='blocked-before-launch'; install='blocked-before-installer'
    desktop='foreground-ownership-unverified'; nativePicker='blocked-no-process-bound-dialog-witness'; providerDispatch='not-exercised'
    diagnostic=$null; canaries=[ordered]@{ parentBeforeRule=$null; parentBeforeProbe=$null; child=$null; parentAfterProbe=$null }; cleanup='pending'; rows=@()
}
$rows = @('windows.picker.muse','windows.picker.antigravity','windows.approval.codex','windows.public.execute',
    'windows.standard.consent','windows.standard.execute','windows.standard.one-use-ledger',
    'windows.revocation.no-dispatch','windows.stop.retirement','windows.strict.refusal-no-dispatch')
$result.rows = @($rows | ForEach-Object { @{ id=$_;status='blocked';reason='functional-action-not-exercised' } })
$scratch = $null
$user = $null
$profile = $null
$ruleName = $null
$job = $null
$child = $null
$loopback = $null
try {
    $build = Read-ReleaseBinding $Binding $AssetDir (Join-Path $PSScriptRoot '../assets-windows-linux.txt')
    $result.build = $build
    $root = git -C $PSScriptRoot rev-parse --show-toplevel
    if ($LASTEXITCODE -ne 0 -or (git -C $root rev-parse HEAD) -cne $build.harnessSha -or $LASTEXITCODE -ne 0) {
        throw 'Harness checkout does not match the event head.'
    }
    git -C $root diff --quiet $build.harnessSha -- .github/workflows/v106-windows-installed-functional.yml scripts/release/verify scripts/release/assets-windows-linux.txt
    if ($LASTEXITCODE -ne 0) { throw 'Harness working files differ from the event head.' }
    $wrapper = 'scripts/release/verify/v106-windows-installed-functional.ps1'
    git -C $root ls-files --error-unmatch -- $wrapper | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'The approved runner is untracked.' }
    $result.phase = 'owned-profile-and-stage'
    Import-NativeWitness
    $case = [guid]::NewGuid().ToString('N').Substring(0,12)
    $userName = "MhQa$case"
    $scratch = (New-Item -ItemType Directory -Path (Join-Path (Get-PlainPath $env:ProgramData -Directory) "MuskegFunctional-$case")).FullName
    $workDir = (New-Item -ItemType Directory -Path (Join-Path $scratch 'work')).FullName
    $password = ConvertTo-SecureString ("MuskegQA!9" + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
    $user = New-LocalUser -Name $userName -Password $password -AccountNeverExpires
    if ($user.SID -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID) {
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    }
    $sid = $user.SID.Value
    $profileRoot = [Environment]::ExpandEnvironmentVariables(
        (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList').ProfilesDirectory)
    $profile = Join-Path (Get-PlainPath $profileRoot -Directory) $userName
    if ((Test-Path -LiteralPath $profile) -or (Get-CimInstance Win32_UserProfile -Filter "SID='$sid'" -OperationTimeoutSec 15)) {
        throw 'The scoped profile already exists.'
    }
    $acl = Join-Path $env:SystemRoot 'System32/icacls.exe'
    & $acl $scratch /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' ('*{0}:(OI)(CI)RX' -f $sid) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Unable to protect staged inputs.' }
    & $acl $workDir /grant:r ('*{0}:(OI)(CI)M' -f $sid) | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Unable to permit scoped output.' }
    $stagedWrapper = Join-Path $scratch 'v106-windows-installed-functional.ps1'
    Copy-Item -LiteralPath (Get-PlainPath $PSCommandPath) -Destination $stagedWrapper

    $result.phase = 'scoped-firewall-preflight'
    $result.diagnostic = 'effective-firewall-profiles'
    $profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore)
    if ($profiles.Count -ne 3 -or @($profiles | Where-Object {
        $_.Enabled -ne 'True' -or $_.AllowLocalFirewallRules -eq 'False'
    }).Count -or (Get-Service MpsSvc).Status -ne 'Running') { throw 'Effective firewall profiles unavailable.' }
    $result.diagnostic = 'owned-loopback-listener'
    $loopback = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
    $loopback.Start(8)
    $loopbackPort = $loopback.LocalEndpoint.Port

    $offHost = $null
    $offHostReason = 'publisher-metadata-invalid'
    try {
        $networks = @(Read-PublisherNetworks $Binding $build.webRangesSha256)
        $offHost = Resolve-OffHostCanary $networks ([ref]$offHostReason)
    } catch { $offHost = $null }
    $result.offHostResolution = $offHostReason
    $offHostUnavailable = if ($offHost) { 'address-unavailable' } else { $offHostReason }
    if ($offHost) {
        # Hand the same numeric destination to the child through the existing read-only stage.
        [IO.File]::WriteAllText((Join-Path $scratch 'off-host-canary-ip'),$offHost.ToString())
    }
    $result.diagnostic = 'parent-control-before-rule'
    $result.canaries.parentBeforeRule = Get-CanaryPair $loopbackPort $offHost $offHostUnavailable
    $ruleName = "MuskegFunctional-$case"
    $descriptor = "D:(A;;CC;;;$sid)"
    $firewall = @{
        Name=$ruleName; DisplayName=$ruleName; Direction='Outbound'; Action='Block'; Enabled='True'
        Profile='Any'; LocalUser=$descriptor; RemoteAddress='Any'; PolicyStore='PersistentStore'
    }
    $result.diagnostic = 'create-scoped-outbound-rule'
    $null = New-NetFirewallRule @firewall
    $result.diagnostic = 'read-effective-outbound-rule'
    $rule = Get-NetFirewallRule -Name $ruleName -PolicyStore ActiveStore
    if ($rule.Enabled -ne 'True' -or $rule.Direction -ne 'Outbound' -or $rule.Action -ne 'Block' -or
        $rule.Profile -ne 'Any') { throw 'Unexpected effective outbound rule properties.' }
    $result.diagnostic = 'verify-effective-rule-user'
    $security = Get-NetFirewallSecurityFilter -AssociatedNetFirewallRule $rule
    if ($security.LocalUser -cne $descriptor) { throw 'Unexpected effective outbound rule user scope.' }
    $result.diagnostic = 'verify-effective-rule-addresses'
    $addresses = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule
    $remoteAddresses = @($addresses.RemoteAddress)
    if ($remoteAddresses.Count -ne 1 -or $remoteAddresses[0] -cne 'Any') {
        throw 'Expected exactly Any in the effective outbound rule address scope.'
    }
    $result.diagnostic = 'parent-control-with-rule'
    $result.canaries.parentBeforeProbe = Get-CanaryPair $loopbackPort $offHost $offHostUnavailable
    $result.diagnostic = $null
    $gate = Join-Path $scratch 'authorized'
    $settings = Join-Path $scratch 'child-settings.json'
    $config = @{
        user=$userName; sid=$sid; profile=$profile; work=$workDir; gate=$gate
        loopbackPort=$loopbackPort; offHostUnavailable=$offHostUnavailable
    }
    $config | ConvertTo-Json | Set-Content -LiteralPath $settings
    $result.phase = 'standard-user-launch'
    $result.diagnostic = 'configure-credentialed-process'
    $process = [Diagnostics.ProcessStartInfo]::new((Join-Path $PSHOME 'pwsh.exe'))
    $process.UseShellExecute = $false
    $process.LoadUserProfile = $true
    $process.UserName = $userName
    $process.Domain = $env:COMPUTERNAME
    $process.Password = $password
    $process.WorkingDirectory = $workDir
    $process.Environment.Clear()
    foreach ($name in @('SystemRoot','WINDIR','SystemDrive','ProgramData','ProgramFiles','ProgramFiles(x86)','COMSPEC')) {
        $setting = [Environment]::GetEnvironmentVariable($name)
        if ($setting) { $process.Environment[$name] = $setting }
    }
    $process.Environment['TEMP'] = $workDir
    $process.Environment['TMP'] = $workDir
    $process.Environment['Path'] = "$env:SystemRoot\System32;$env:SystemRoot"
    foreach ($arg in @('-NoLogo','-NoProfile','-NonInteractive','-File',
        $stagedWrapper,'-ChildSettings',$settings)) {
        $process.ArgumentList.Add($arg)
    }
    $result.diagnostic = 'create-credentialed-process'
    $child = [Diagnostics.Process]::Start($process)
    if (-not $child) { throw 'Credentialed process handle unavailable.' }
    $result.diagnostic = 'assign-owned-job'
    $job = [V106Functional]::Contain($child)
    $result.diagnostic = 'inspect-standard-user-token'
    if (-not [V106Functional]::Standard($child,$sid)) { throw 'Dedicated child token unavailable.' }
    $result.standardUserToken = $true
    $result.diagnostic = 'release-probe-gate'
    [IO.File]::WriteAllText($gate,'authorized')
    $result.diagnostic = 'wait-for-probe-exit'
    $probeExited = $child.WaitForExit(90000)
    $result.canaries.parentAfterProbe = Get-CanaryPair $loopbackPort $offHost $offHostUnavailable
    if (-not $probeExited -or $child.ExitCode -ne 0) { throw 'Owned functional child timed out or failed.' }

    $result.diagnostic = 'read-probe-receipt'
    $childResult = Get-PlainPath (Join-Path $workDir 'child-result.json')
    if ((Get-Item -LiteralPath $childResult).Length -gt 4096) { throw 'Child receipt size invalid.' }
    $footer = Get-Content -LiteralPath $childResult -Raw | ConvertFrom-Json
    $result.diagnostic = 'evaluate-probe-receipt'
    foreach ($field in @('token','desktop')) {
        if ($footer.$field -isnot [bool]) { throw 'Child receipt witness must be boolean.' }
    }
    if ($footer.phase -in @('profile','scoped-canary','host-preflight-complete')) { $result.phase = $footer.phase }
    if ($footer.desktop -eq $true) { $result.desktop = 'same-user-foreground-observed' }
    if ($footer.canaries) {
        foreach ($field in @('loopback','offHost')) {
            $category = $footer.canaries.$field
            $connected = $footer.canaries.($field + 'Connected')
            if ($category -isnot [string] -or $category -cnotin $script:CanaryOutcomes -or
                $connected -isnot [bool] -or $connected -ne ($category -ceq 'connected')) {
                throw 'Child canary receipt invalid.'
            }
        }
        $result.canaries.child = @{ loopback=$footer.canaries.loopback; offHost=$footer.canaries.offHost }
    }
    $controls = @($result.canaries.parentBeforeRule,$result.canaries.parentBeforeProbe,$result.canaries.parentAfterProbe)
    if ($footer.token -eq $true -and $result.canaries.child -and $result.canaries.child.loopback -ceq 'connected' -and
        $result.canaries.child.offHost -ceq 'access-denied' -and
        @($controls | Where-Object { $_.loopbackConnected -and $_.offHostConnected }).Count -eq 3) {
        $result.phase = 'host-preflight-complete'
        $result.network = 'loopback-allowed-single-off-host-tcp-access-denied'
        $result.status = 'host-preflight-passed'
        $result.diagnostic = $null
    }
} catch {
    if ($result.diagnostic) {
        $failure = Get-SanitizedFailure $_.Exception
        foreach ($field in $failure.Keys) { $result[$field] = $failure[$field] }
        if ($result.diagnostic -ceq 'create-scoped-outbound-rule' -and
            $_.FullyQualifiedErrorId -cmatch '\AWindows System Error ([0-9]{1,10}),New-NetFirewallRule\z') {
            $result.windowsErrorCode = [long]$Matches[1]
        }
    }
    Write-Warning ('Hosted functional smoke stopped at ' + $result.phase + '.')
} finally {
    $cleanup = [Collections.Generic.List[string]]::new()
    if ($child) {
        try {
            if ($job) { [V106Functional]::Retire($job) }
            elseif (-not $child.HasExited) { $child.Kill(); if (-not $child.WaitForExit(5000)) { throw 'Child did not stop.' } }
        } catch { $cleanup.Add('owned-job') }
        finally { if ($job) { $job.Dispose() }; $child.Dispose() }
    }
    if ($loopback) { $loopback.Stop() }
    if ($user) {
        try {
            $profileFilter = "SID='$($user.SID.Value)'"
            $profileStep = 'query-owned-profile'
            $ownedProfile = Get-CimInstance Win32_UserProfile -Filter $profileFilter -OperationTimeoutSec 15
            $unloadClock = [Diagnostics.Stopwatch]::StartNew()
            while ($ownedProfile) {
                $profileStep = 'verify-owned-profile-path'
                if ($ownedProfile.SID -cne $user.SID.Value -or $ownedProfile.LocalPath -ine $profile) {
                    throw 'Profile identity or path unverified.'
                }
                $profileStep = 'verify-owned-job-before-profile-removal'
                if ($cleanup.Contains('owned-job')) { throw 'Owned process retirement unverified.' }
                $profileStep = 'verify-owned-profile-unloaded'
                if ($ownedProfile.Loaded -isnot [bool]) { throw 'Profile load state unverified.' }
                if (-not $ownedProfile.Loaded) { break }
                $remaining = 15 - $unloadClock.Elapsed.TotalSeconds
                if ($remaining -lt 1.25) { throw 'Profile still loaded after bounded wait.' }
                Start-Sleep -Milliseconds 250
                $profileStep = 'query-owned-profile-unload-state'
                $queryTimeout = [uint32][Math]::Min(3, [Math]::Floor($remaining - 0.25))
                $ownedProfile = Get-CimInstance Win32_UserProfile -Filter $profileFilter -OperationTimeoutSec $queryTimeout
            }
            if ($ownedProfile) {
                $profileStep = 'remove-owned-profile'
                Remove-CimInstance -InputObject $ownedProfile -OperationTimeoutSec 20
            }
            $profileStep = 'verify-owned-profile-path-absent'
            if ($profile -and (Test-Path -LiteralPath $profile -ErrorAction Stop)) { throw 'Owned profile path remains.' }
            $profileStep = 'verify-owned-profile-registration-absent'
            if (Get-CimInstance Win32_UserProfile -Filter $profileFilter -OperationTimeoutSec 15) {
                throw 'Owned profile registration remains.'
            }
        } catch {
            $cleanup.Add('profile')
            $result.profileCleanupDiagnostic = Get-SanitizedFailure $_.Exception
            $result.profileCleanupDiagnostic.step = $profileStep
        }
        try {
            Remove-LocalUser -SID $user.SID
            if (Get-LocalUser | Where-Object { $_.SID -eq $user.SID }) { throw 'Owned local account remains.' }
        } catch { $cleanup.Add('account') }
    }
    if ($ruleName) {
        try {
            $rule = Get-NetFirewallRule -PolicyStore PersistentStore | Where-Object Name -CEQ $ruleName
            if ($rule) { Remove-NetFirewallRule -InputObject $rule }
            foreach ($store in @('PersistentStore','ActiveStore')) {
                if (Get-NetFirewallRule -PolicyStore $store | Where-Object Name -CEQ $ruleName) {
                    throw 'Owned firewall rule remains.'
                }
            }
        } catch { $cleanup.Add('firewall-rule') }
    }
    if ($scratch) {
        try {
            $directories = [Collections.Generic.Stack[string]]::new()
            $directories.Push((Get-PlainPath $scratch -Directory))
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $count = 0
            while ($directories.Count) {
                foreach ($entry in Get-ChildItem -LiteralPath ($directories.Pop()) -Force) {
                    if (++$count -gt 70000 -or $clock.Elapsed.TotalSeconds -gt 30 -or
                        $entry.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw 'Scratch content requires runner retirement.' }
                    if ($entry.PSIsContainer) { $directories.Push($entry.FullName) }
                }
            }
            Remove-Item -LiteralPath $scratch -Recurse -Force
            if (Test-Path -LiteralPath $scratch -ErrorAction Stop) { throw 'Owned scratch path remains.' }
        } catch { $cleanup.Add('scratch') }
    }
    $result.cleanup = if ($cleanup.Count) { 'failed' } else { 'verified' }
    $result.cleanupFailures = @($cleanup)
    if ($cleanup.Count) { $result.status = 'failed' }
    $result | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $evidence 'result.json')
}
if ($result.status -cne 'host-preflight-passed') {
    throw 'Hosted functional smoke failed or was blocked. See the sanitized receipt.'
}
