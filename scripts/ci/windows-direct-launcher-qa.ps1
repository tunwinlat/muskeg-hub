# This fixture uses only a disposable local account and files on a GitHub-hosted runner.
$ErrorActionPreference = 'Stop'
$case = [guid]::NewGuid().ToString('N').Substring(0, 12)
$scratch = New-Item -ItemType Directory -Path (Join-Path $env:ProgramData "muskeg-direct-qa-$case")
$root = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$compiler = Join-Path $root 'apps/electron/scripts/compile-win-x64.ps1'
$native = Join-Path $root 'packages/shared/src/agent/backend/windows-direct'
$launcher = Join-Path $scratch.FullName 'muskeg-direct-provider.exe'
$fixture = Join-Path $scratch.FullName 'launcher-fixture.exe'
$stdout = Join-Path $scratch.FullName 'stdout.log'
$stderr = Join-Path $scratch.FullName 'stderr.log'
$user = $null
$child = $null
try {
    & $compiler -Source (Join-Path $native 'launcher.cpp') -Output $launcher -Libraries @('advapi32.lib', 'bcrypt.lib')
    & $compiler -Source (Join-Path $native 'launcher-fixture.cpp') -Output $fixture -Libraries @('advapi32.lib')
    $digest = (Get-FileHash -LiteralPath $fixture -Algorithm SHA256).Hash.ToLowerInvariant()
    $role = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$role.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        & $fixture $launcher $digest
        if ($LASTEXITCODE -ne 0) { throw "Direct launcher fixture failed with exit $LASTEXITCODE." }
        return
    }
    & $launcher --probe
    if ($LASTEXITCODE -ne 125) { throw 'Direct provider launcher did not refuse the elevated runner.' }
    $password = ConvertTo-SecureString ("DirectQA!" + [guid]::NewGuid().ToString('N') + '9') -AsPlainText -Force
    $user = New-LocalUser -Name "DirectQA$case" -Password $password
    $usersGroup = 'S-1-5-32-545'
    if ($user.SID -notin (Get-LocalGroupMember -SID $usersGroup).SID) {
        Add-LocalGroupMember -SID $usersGroup -Member $user
    }
    & icacls.exe $scratch.FullName /grant "*$($user.SID.Value):(OI)(CI)RX" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot grant the disposable fixture user read access.' }
    $launch = @{
        FilePath = $fixture
        ArgumentList = '"{0}" {1}' -f $launcher, $digest
        Credential = [pscredential]::new(".\$($user.Name)", $password)
        LoadUserProfile = $true
        PassThru = $true
        WorkingDirectory = $scratch.FullName
        RedirectStandardOutput = $stdout
        RedirectStandardError = $stderr
    }
    $child = Start-Process @launch
    if (-not $child.WaitForExit(90000)) { throw 'Standard-user fixture did not exit.' }
    Get-Content -LiteralPath $stdout, $stderr
    if ($child.ExitCode -ne 0) { throw "Standard-user fixture failed with exit $($child.ExitCode)." }
} finally {
    try {
        if ($child -and -not $child.HasExited) {
            $child.Kill($true)
            if (-not $child.WaitForExit(10000)) { throw 'Owned Windows fixture did not stop.' }
        }
    } finally {
        try {
            if ($user) {
                try { Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID.Value)'" | Remove-CimInstance }
                finally { Remove-LocalUser -SID $user.SID }
            }
        } finally {
            Remove-Item -LiteralPath $scratch.FullName -Recurse -Force
        }
    }
}
