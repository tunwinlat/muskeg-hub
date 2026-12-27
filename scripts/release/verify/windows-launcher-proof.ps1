$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'The temporary fixture certificate and user require a disposable GitHub-hosted Windows runner.'
}
$root = $env:GITHUB_WORKSPACE
$receipts = New-Item -ItemType Directory (Join-Path $env:RUNNER_TEMP 'launcher-proof-receipts')
$source = Join-Path $root 'packages/shared/src/agent/backend/native/windows'
$stage = New-Item -ItemType Directory (Join-Path $env:ProgramFiles ('MuskegLauncherProof-' + [guid]::NewGuid().ToString('N')))
$obj = New-Item -ItemType Directory (Join-Path $env:RUNNER_TEMP 'launcher-proof-sources')
$vs = & "${env:ProgramFiles(x86)}/Microsoft Visual Studio/Installer/vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0 -or !$vs) { throw 'MSVC x64 Build Tools are required.' }

function Invoke-Compile([string]$Arguments) {
    Push-Location $obj.FullName
    try {
        cmd.exe /d /c ('call "{0}\VC\Auxiliary\Build\vcvars64.bat" && cl.exe /nologo /std:c++17 /EHsc /W4 /MT {1}' -f $vs, $Arguments)
        if ($LASTEXITCODE -ne 0) { throw 'MSVC compile or link failed.' }
    } finally { Pop-Location }
}

$certificate = $null
$user = $null
$test = $null
try {
    $fixture = Join-Path $stage.FullName 'proof-fixture.exe'
    $driver = Join-Path $stage.FullName 'proof-driver.exe'
    Invoke-Compile ('"{0}/windows-launcher-proof-fixture.cpp" /Fe:"{1}" /link advapi32.lib' -f $PSScriptRoot, $fixture)
    $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=Muskeg Hosted Launcher Fixture,O=Muskeg Hosted Launcher Fixture' -CertStoreLocation Cert:\CurrentUser\My
    $publicCert = Join-Path $obj.FullName 'launcher-public.cer'
    Export-Certificate -Cert $certificate -FilePath $publicCert | Out-Null
    Import-Certificate -FilePath $publicCert -CertStoreLocation Cert:\LocalMachine\Root | Out-Null
    $signature = Set-AuthenticodeSignature -LiteralPath $fixture -Certificate $certificate -HashAlgorithm SHA256
    if ($signature.Status -ne 'Valid') { throw "Fixture Authenticode signing failed: $($signature.Status)." }
    $digest = (Get-FileHash -LiteralPath $fixture).Hash.ToLowerInvariant()
    $size = (Get-Item -LiteralPath $fixture).Length
    $altered = [IO.File]::ReadAllBytes($fixture)
    $altered[64] = $altered[64] -bxor 1
    [IO.File]::WriteAllBytes((Join-Path $stage.FullName 'proof-fixture-altered.exe'), $altered)

    $files = @('image-admission.cpp', 'image-admission.h', 'launcher-core.cpp', 'launcher-core.h', 'scope-admission.cpp', 'scope-admission.h', 'scope-token-policy.cpp', 'scope-token-policy.h', 'vendor-descriptors.h')
    $hashes = @{}
    foreach ($file in $files) {
        $path = Join-Path $source $file
        $hashes[$file] = (Get-FileHash -LiteralPath $path).Hash
        Copy-Item -LiteralPath $path -Destination $obj.FullName
    }
    # Replace descriptors only in the disposable compilation directory. The production
    # compilation units remain byte-identical and no package build or vendor code is used.
    $descriptorFile = Join-Path $obj.FullName 'vendor-descriptors.h'
    $descriptor = Get-Content -Raw -LiteralPath $descriptorFile
    $fixtures = @"
inline constexpr VendorDescriptor kAntigravity{
    Vendor::Antigravity, L"fixture", $size, DigestAlgorithm::Sha256,
    "$digest", L"Muskeg Hosted Launcher Fixture"};
inline constexpr VendorDescriptor kMuse{
    Vendor::Muse, L"fixture", $size, DigestAlgorithm::Sha256,
    "$digest", L"Different Fixture Publisher"};
"@
    $pattern = '(?s)inline constexpr VendorDescriptor kAntigravity\{.*?\};\s*inline constexpr VendorDescriptor kMuse\{.*?\};'
    if ([regex]::Matches($descriptor, $pattern).Count -ne 1) { throw 'Unexpected production descriptor layout.' }
    [regex]::Replace($descriptor, $pattern, $fixtures) | Set-Content -LiteralPath $descriptorFile
    Invoke-Compile ('/I"{0}" /D_WIN32_WINNT=0x0A00 "image-admission.cpp" "launcher-core.cpp" "scope-admission.cpp" "scope-token-policy.cpp" "{1}/windows-launcher-proof-driver.cpp" /Fe:"{2}" /link advapi32.lib secur32.lib userenv.lib shell32.lib ole32.lib uuid.lib' -f $obj.FullName, $PSScriptRoot, $driver)

    $password = ConvertTo-SecureString ("Qa9!" + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
    $user = New-LocalUser -Name ('LaunchQA' + [guid]::NewGuid().ToString('N').Substring(0, 10)) -Password $password
    if ($user.SID -notin (Get-LocalGroupMember -SID 'S-1-5-32-545').SID) {
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    }
    $runner = Join-Path $stage.FullName 'windows-launcher-proof-user.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'windows-launcher-proof-user.ps1') -Destination $runner
    foreach ($item in @($fixture, "$($stage.FullName)/proof-fixture-altered.exe", $driver, $runner, $stage.FullName)) {
        $acl = Get-Acl -LiteralPath $item
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($sid in @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', $user.SID.Value, 'S-1-15-2-2')) {
            $rights = if ($sid -in @($user.SID.Value, 'S-1-15-2-2')) { 'ReadAndExecute' } else { 'FullControl' }
            $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid), $rights, 'Allow'))
        }
        Set-Acl -LiteralPath $item -AclObject $acl
    }
    @{
        revision = (git rev-parse HEAD)
        runId = $env:GITHUB_RUN_ID
        runAttempt = $env:GITHUB_RUN_ATTEMPT
        os = [Environment]::OSVersion.VersionString
        productionSourceSha256 = $hashes
        driverSha256 = (Get-FileHash -LiteralPath $driver).Hash
        fixtureSha256 = $digest
        testDescriptorSha256 = (Get-FileHash -LiteralPath $descriptorFile).Hash
    } | ConvertTo-Json | Set-Content (Join-Path $receipts.FullName 'build.json')
    $pwsh = (Get-Command pwsh -CommandType Application -TotalCount 1).Source
    $test = Start-Process -FilePath $pwsh -ArgumentList "-NoProfile -File `"$runner`" -ProofDirectory `"$($stage.FullName)`" -UserSid $($user.SID.Value)" `
        -WorkingDirectory $stage.FullName -Credential ([pscredential]::new(".\$($user.Name)", $password)) -LoadUserProfile -PassThru `
        -RedirectStandardOutput (Join-Path $receipts.FullName 'proof.log') `
        -RedirectStandardError (Join-Path $receipts.FullName 'proof-errors.log')
    if (!$test.WaitForExit(120000)) { throw 'Hosted launcher proof timed out.' }
    Get-Content (Join-Path $receipts.FullName 'proof.log')
    if ($test.ExitCode -ne 0) {
        Get-Content (Join-Path $receipts.FullName 'proof-errors.log')
        throw "Hosted launcher proof failed with exit $($test.ExitCode)."
    }
    foreach ($check in @('correct fixture trust', 'writable copy refused mutation', 'cancel with scoped', 'eof with scoped', 'abrupt with scoped')) {
        if (!(Select-String -LiteralPath (Join-Path $receipts.FullName 'proof.log') -SimpleMatch "PASS $check" -Quiet)) {
            throw "Missing launcher proof receipt: $check"
        }
    }
} finally {
    if ($test -and !$test.HasExited) { $test.Kill($true); $null = $test.WaitForExit(10000) }
    try {
        if ($user) {
            try { Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID.Value)'" | Remove-CimInstance }
            finally { Remove-LocalUser -SID $user.SID }
        }
    } finally {
        if ($certificate) {
            Remove-Item -LiteralPath "Cert:\LocalMachine\Root\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($certificate.Thumbprint)" -DeleteKey
        }
    }
}
