param(
    [Parameter(Mandatory)][string]$Broker,
    [Parameter(Mandatory)][string]$EvidenceDir
)

$ErrorActionPreference = 'Stop'
$Broker = (Resolve-Path -LiteralPath $Broker).Path
$publicRoot = [IO.Path]::GetFullPath($env:PUBLIC).TrimEnd([IO.Path]::DirectorySeparatorChar)
if (-not $Broker.StartsWith($publicRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Use an isolated installer under the public test root."
}
$proof = Get-Content -Raw (Join-Path $EvidenceDir 'build.json') | ConvertFrom-Json
$hash = (Get-FileHash -LiteralPath $Broker).Hash
if ($hash -ne $proof.unpackedBrokerSha256) { throw 'Installed broker differs from the unpacked build.' }
$hash | Set-Content (Join-Path $EvidenceDir 'installed-broker-sha256.log')

$caseId = [guid]::NewGuid().ToString('N').Substring(0, 12)
$userName = "BrokerQA$caseId"
$password = ConvertTo-SecureString ("QA" + [guid]::NewGuid().ToString('N') + '9!') -AsPlainText -Force
$scratch = New-Item -ItemType Directory -Path (Join-Path $env:PUBLIC "broker-qa-$caseId")
$driver = Join-Path $scratch 'windows-broker-runtime.ps1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'windows-broker-runtime.ps1') -Destination $driver
$user = $null
$child = $null
try {
    $user = New-LocalUser -Name $userName -Password $password
    $usersGroup = "S-1-5-32-545"
    if ($user.SID -notin (Get-LocalGroupMember -SID $usersGroup).SID) {
        Add-LocalGroupMember -SID $usersGroup -Member $user
    }
    $sid = $user.SID.Value
    & icacls.exe $scratch.FullName /grant ('*{0}:(OI)(CI)(RX)' -f $sid)
    if ($LASTEXITCODE -ne 0) { throw 'Could not grant the standard user access to the test driver.' }
    # Grant read/execute on each installed ancestor up to the public test root.
    $item = Get-Item -LiteralPath $Broker
    do {
        & icacls.exe $item.FullName /grant ('*{0}:(RX)' -f $sid) '*S-1-15-2-1:(RX)'
        if ($LASTEXITCODE -ne 0) { throw 'Could not set the disposable fixture ACL.' }
        $item = if ($item -is [IO.FileInfo]) { $item.Directory } else { $item.Parent }
    } until ($item.FullName -eq $publicRoot)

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
    $child = Start-Process @launch
    if (-not $child.WaitForExit(120000)) { throw 'The installed broker driver timed out.' }
    Get-Content (Join-Path $EvidenceDir 'broker.out.log') | Write-Host
    if ($child.ExitCode -ne 0) { throw "Installed broker checks failed (exit $($child.ExitCode))." }
} finally {
    if ($child -and -not $child.HasExited) {
        $child.Kill()
        $null = $child.WaitForExit(10000)
    }
    try {
        if ($user) {
            # Abrupt termination can leave an AppContainer profile. Delete its
            # disposable owning Windows user profile after all processes exit.
            Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID.Value)'" | Remove-CimInstance
        }
    } finally {
        if ($user) { Remove-LocalUser -SID $user.SID }
        Remove-Item -LiteralPath $scratch.FullName -Recurse -Force
    }
}
