param(
    [Parameter(Mandatory)][string]$Broker,
    [Parameter(Mandatory)][string]$EvidenceDir,
    [switch]$SettingsRefusalsOnly
)

$ErrorActionPreference = 'Stop'
$Broker = (Resolve-Path -LiteralPath $Broker).Path
$programFiles = [Environment]::GetFolderPath("ProgramFiles")
$installPrefix = Join-Path $programFiles "muskeg-smoke-"
if (-not $Broker.StartsWith($installPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Use a disposable install under Program Files."
}
$proof = Get-Content -Raw (Join-Path $EvidenceDir 'build.json') | ConvertFrom-Json
$hash = (Get-FileHash -LiteralPath $Broker).Hash
if ($hash -ne $proof.unpackedBrokerSha256) { throw 'Installed broker differs from the unpacked build.' }
$hash | Set-Content (Join-Path $EvidenceDir 'installed-broker-sha256.log')

$caseId = [guid]::NewGuid().ToString('N').Substring(0, 12)
$userName = "BrokerQA$caseId"
$password = ConvertTo-SecureString ("QA" + [guid]::NewGuid().ToString('N') + '9!') -AsPlainText -Force
$scratch = New-Item -ItemType Directory -Path (Join-Path $programFiles "muskeg-broker-qa-$caseId")
$driver = Join-Path $scratch 'windows-broker-runtime.ps1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'windows-broker-runtime.ps1') -Destination $driver
function Get-ExplicitAccessRuleKeys([Security.AccessControl.FileSystemSecurity]$Acl) {
    $Acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) |
        ForEach-Object { "{0}/{1}/{2}/{3}/{4}" -f $_.IdentityReference.Value,
            $_.AccessControlType, [int]$_.FileSystemRights, $_.InheritanceFlags, $_.PropagationFlags } |
        Sort-Object
}

$user = $null
$child = $null
$primaryError = $null
try {
    $user = New-LocalUser -Name $userName -Password $password
    $usersGroup = "S-1-5-32-545"
    if ($user.SID -notin (Get-LocalGroupMember -SID $usersGroup).SID) {
        Add-LocalGroupMember -SID $usersGroup -Member $user
    }
    $sid = $user.SID.Value
    $runnerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $trustedSids = @($runnerSid, [Security.Principal.SecurityIdentifier]::new("S-1-5-18"),
        [Security.Principal.SecurityIdentifier]::new("S-1-5-32-544"))
    $appPackages = [Security.Principal.SecurityIdentifier]::new("S-1-15-2-1")
    $items = @((Get-Item -LiteralPath $driver), $scratch)
    $item = Get-Item -LiteralPath $Broker
    do {
        $items += $item
        $item = if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent }
    } until ($item.FullName -eq $programFiles)
    foreach ($item in $items) {
        if ($item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
            throw "The broker test path contains a reparse point."
        }
        $acl = if ($item -is [IO.DirectoryInfo]) {
            [Security.AccessControl.DirectorySecurity]::new()
        } else {
            [Security.AccessControl.FileSecurity]::new()
        }
        $acl.SetAccessRuleProtection($true, $false)
        $acl.SetOwner($runnerSid)
        foreach ($trustedSid in $trustedSids) {
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($trustedSid, "FullControl", "Allow"))
        }
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user.SID, "ReadAndExecute", "Allow"))
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($appPackages, "ReadAndExecute", "Allow"))
        Set-Acl -LiteralPath $item.FullName -AclObject $acl
        $actual = Get-Acl -LiteralPath $item.FullName
        # Windows may add DACL control flags when storing a descriptor.
        # Compare ownership, protection and ACEs instead of raw SDDL text.
        $actualOwner = $actual.GetOwner([Security.Principal.SecurityIdentifier])
        if ($actualOwner -notin $trustedSids) {
            throw "Unexpected fixture owner on $($item.Name)."
        }
        $expectedRules = @(Get-ExplicitAccessRuleKeys $acl)
        $storedRules = @(Get-ExplicitAccessRuleKeys $actual)
        if (-not $actual.AreAccessRulesProtected -or
            ($null -ne (Compare-Object -ReferenceObject $expectedRules -DifferenceObject $storedRules))) {
            throw "Unexpected stored access rules on $($item.Name) (protected: $($actual.AreAccessRulesProtected), expected ACEs: $($expectedRules.Count), stored ACEs: $($storedRules.Count))."
        }
    }

    $runner = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $runner.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'The elevated caller refusal check requires an elevated runner.'
    }
    $start = [Diagnostics.ProcessStartInfo]::new($Broker)
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $elevated = [Diagnostics.Process]::Start($start)
    try {
        if (-not $elevated.WaitForExit(5000) -or $elevated.ExitCode -ne 10) {
            throw 'Broker failed to refuse the elevated caller.'
        }
        'PASS elevated caller refused' | Set-Content (Join-Path $EvidenceDir 'broker-elevated.log')
    } finally {
        if (-not $elevated.HasExited) {
            $elevated.Kill()
            $null = $elevated.WaitForExit(5000)
        }
        $elevated.Dispose()
    }

    $launch = @{
        FilePath = (Get-Process -Id $PID).Path
        Credential = [pscredential]::new(".\$userName", $password)
        LoadUserProfile = $true
        PassThru = $true
        WorkingDirectory = $scratch.FullName
        ArgumentList = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Broker "{1}" -ExpectedUserSid {2}' -f $driver, $Broker, $sid
        RedirectStandardOutput = Join-Path $EvidenceDir 'broker.out.log'
        RedirectStandardError = Join-Path $EvidenceDir 'broker.err.log'
    }
    $taskArguments = $launch.ArgumentList + ' -SessionZeroOnly'
    if ($SettingsRefusalsOnly) { $launch.ArgumentList += ' -OversizedOnly' }
    $child = Start-Process @launch
    if (-not $child.WaitForExit(120000)) { throw 'The installed broker driver timed out.' }
    Get-Content (Join-Path $EvidenceDir 'broker.out.log') | Write-Host
    if ($child.ExitCode -ne 0) { throw "Installed broker checks failed (exit $($child.ExitCode))." }

    # Inject an OS-level image access denial only on this disposable QA copy.
    # The regular caller can start the broker, while its AppContainer cannot
    # start the suspended fixture from the same image.
    $brokerAcl = Get-Acl -LiteralPath $Broker
    $withoutContainer = Get-Acl -LiteralPath $Broker
    $withoutContainer.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($appPackages, 'ReadAndExecute', 'Deny'))
    try {
        Set-Acl -LiteralPath $Broker -AclObject $withoutContainer
        $launch.ArgumentList = $taskArguments.Replace(' -SessionZeroOnly', ' -ProtectedLaunchDeniedOnly')
        $launch.RedirectStandardOutput = Join-Path $EvidenceDir 'broker-protected-launch.out.log'
        $launch.RedirectStandardError = Join-Path $EvidenceDir 'broker-protected-launch.err.log'
        $child = Start-Process @launch
        if (-not $child.WaitForExit(25000) -or $child.ExitCode -ne 0) {
            throw 'Installed broker did not qualify OS-enforced failure to launch the protected fixture.'
        }
        Get-Content -LiteralPath $launch.RedirectStandardOutput | Write-Host
    } finally {
        Set-Acl -LiteralPath $Broker -AclObject $brokerAcl
    }

    $taskName = "MuskegBrokerQA-$caseId"
    $principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$userName" -LogonType S4U -RunLevel Limited
    $taskAction = New-ScheduledTaskAction -Execute $launch.FilePath -WorkingDirectory $scratch.FullName `
        -Argument $taskArguments
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $taskName -Action $taskAction -Principal $principal -Settings $settings | Out-Null
    try {
        $before = (Get-ScheduledTaskInfo -TaskName $taskName).LastRunTime
        Start-ScheduledTask -TaskName $taskName
        $deadline = [DateTime]::UtcNow.AddSeconds(45)
        do {
            Start-Sleep -Milliseconds 250
            $task = Get-ScheduledTask -TaskName $taskName
            $info = Get-ScheduledTaskInfo -TaskName $taskName
        } until (($info.LastRunTime -gt $before -and $task.State -eq 'Ready') -or [DateTime]::UtcNow -ge $deadline)
        if ($info.LastRunTime -le $before -or $task.State -ne 'Ready' -or $info.LastTaskResult -ne 0) {
            throw "Session-zero broker refusal check did not pass (task result $($info.LastTaskResult), state $($task.State))."
        }
        'PASS standard caller in session zero refused before broker emitted READY' |
            Set-Content (Join-Path $EvidenceDir 'broker-session-zero.log')
    } finally {
        if ((Get-ScheduledTask -TaskName $taskName).State -eq 'Running') {
            Stop-ScheduledTask -TaskName $taskName
        }
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }

    $after = (Get-FileHash -LiteralPath $Broker).Hash
    if ($after -ne $proof.unpackedBrokerSha256) { throw "Broker bytes changed during installed QA." }
    $after | Set-Content (Join-Path $EvidenceDir "verified-broker-sha256.log")
} catch {
    $primaryError = $_
    ($_ | Out-String) | Set-Content (Join-Path $EvidenceDir "broker-driver-error.log")
    throw
} finally {
    try {
        if ($child -and -not $child.HasExited) {
            $child.Kill()
            $null = $child.WaitForExit(10000)
        }
        try {
            if ($user) {
                # Abrupt termination can leave an AppContainer profile. Delete
                # its disposable owning Windows profile after all processes exit.
                Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID.Value)'" | Remove-CimInstance
            }
        } finally {
            if ($user) { Remove-LocalUser -SID $user.SID }
        }
    } catch {
        if (-not $primaryError) { throw }
        Write-Warning "Broker user cleanup failed: $($_.Exception.Message)"
    } finally {
        try {
            Remove-Item -LiteralPath $scratch.FullName -Recurse -Force
        } catch {
            if (-not $primaryError) { throw }
            Write-Warning "Broker scratch cleanup failed: $($_.Exception.Message)"
        }
    }
}
