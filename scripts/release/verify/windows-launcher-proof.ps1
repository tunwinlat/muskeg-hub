param([ValidateSet("console", "gui", "detached")][string]$FixtureSubsystem = "console")

$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'The disposable test user require a disposable GitHub-hosted Windows runner.'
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

$user = $null
$test = $null
try {
    $fixture = Join-Path $stage.FullName 'proof-fixture.exe'
    $driver = Join-Path $stage.FullName 'proof-driver.exe'
    Invoke-Compile ('"{0}/windows-launcher-proof-fixture.cpp" /Fe:"{1}" /link advapi32.lib /ENTRY:ProofEntry /SUBSYSTEM:{2}' -f $PSScriptRoot, $fixture, $(if ($FixtureSubsystem -eq 'gui') { 'WINDOWS' } else { 'CONSOLE' }))
    $digest = (Get-FileHash -LiteralPath $fixture).Hash.ToLowerInvariant()
    $size = (Get-Item -LiteralPath $fixture).Length
    $altered = [IO.File]::ReadAllBytes($fixture)
    $altered[64] = $altered[64] -bxor 1
    [IO.File]::WriteAllBytes((Join-Path $stage.FullName 'proof-fixture-altered.exe'), $altered)

    $candidate = 'b05fed8ebd25fc6a459e6f8565b1c24667f37965'
    $expectedHashes = @{
        'image-admission.cpp' = 'EC573E608B33305355C8A1A784228364D21355D473519BC14A641C19466E5877'
        'image-admission.h' = 'CF435E23160E65AFD7153D847404440D6E3C9C0F045EBEF76DDEB1CAE901CD6A'
        'launcher-core.cpp' = '79CC167BD0CDB744C36CB30CE65B57059D15D93F4A435F770777F1A5BA1D1C8E'
        'launcher-core.h' = '4F221019F59E9054B00D7EEABB860B74C3E217E8AD9307E4F6A910F67099AA2F'
        'scope-admission.cpp' = 'A9B3F889CC805E11867417ED4A0EC8C78E85837C08A286E0A0B46060FCEF818B'
        'scope-admission.h' = 'F924EEC4E9968E8C2638041BF67C91E8A568C32C794F96C6163C990C4DE28EAD'
        'scope-token-policy.cpp' = '0BFCC7914DC8270A789D749DD7223F94D846418466E2EE9C334F30602FDEB127'
        'scope-token-policy.h' = '10F0848F5E6DE6183A2B038398CDE3C233322DB032DBB3E7D9B2B04A2A06932F'
        'vendor-descriptors.h' = '433F0332D0720B88FCC4B5FE9BBF2AC255F93A786F311623A028D369799D0D5E'
    }
    $hashes = @{}
    foreach ($file in $expectedHashes.Keys) {
        $path = Join-Path $source $file
        $normalized = [IO.File]::ReadAllText($path).Replace("`r`n", "`n")
        $hashes[$file] = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($normalized)))
        if ($hashes[$file] -cne $expectedHashes[$file]) { throw "Production candidate source mismatch: $file" }
        Copy-Item -LiteralPath $path -Destination $obj.FullName
    }
    # This copied build admits only the compiled fixture descriptor. Skip publisher
    # verification here because this fixture is unsigned. No production file changes.
    $imageCopy = Join-Path $obj.FullName 'image-admission.cpp'
    $original = Get-Content -Raw -LiteralPath $imageCopy
    $publisherCheck = '!digest(h, *desc) || !trusted(h, path, *desc)'
    if ($original.IndexOf($publisherCheck) -lt 0 -or
        $original.IndexOf($publisherCheck) -ne $original.LastIndexOf($publisherCheck)) {
        throw 'Expected one publisher check in the exact candidate source.'
    }
    $testImage = $original.Replace($publisherCheck, '!digest(h, *desc)')
    Set-Content -LiteralPath $imageCopy -Value $testImage -NoNewline -Encoding utf8
    # Replace descriptors only in the disposable compilation directory.
    # The fixture is the only image descriptor whose bytes can pass.
    $descriptorFile = Join-Path $obj.FullName 'vendor-descriptors.h'
    $descriptor = Get-Content -Raw -LiteralPath $descriptorFile
    $fixtures = @"
inline constexpr VendorDescriptor kAntigravity{
    Vendor::Antigravity, L"fixture", $size, DigestAlgorithm::Sha256,
    "$digest", L"Muskeg Hosted Launcher Fixture"};
inline constexpr VendorDescriptor kMuse{
    Vendor::Muse, L"disabled", 0, DigestAlgorithm::Sha256,
    "", L""};
"@
    $pattern = '(?s)inline constexpr VendorDescriptor kAntigravity\{.*?\};\s*inline constexpr VendorDescriptor kMuse\{.*?\};'
    if ([regex]::Matches($descriptor, $pattern).Count -ne 1) { throw 'Unexpected production descriptor layout.' }
    [regex]::Replace($descriptor, $pattern, $fixtures) | Set-Content -LiteralPath $descriptorFile
    $launcherCopy = Join-Path $obj.FullName "launcher-core.cpp"
    if ($FixtureSubsystem -eq "detached") {
        $launcher = Get-Content -Raw -LiteralPath $launcherCopy
        $consoleFlag = "CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT"
        if ($launcher.IndexOf($consoleFlag) -lt 0 -or
            $launcher.IndexOf($consoleFlag) -ne $launcher.LastIndexOf($consoleFlag)) {
            throw "Expected one launcher console flag in the exact candidate source."
        }
        $launcher.Replace($consoleFlag, "DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT") |
            Set-Content -LiteralPath $launcherCopy -NoNewline -Encoding utf8
    }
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
        fixtureSubsystem = $(if ($FixtureSubsystem -eq "gui") { "gui" } else { "console" })
        detachedProcess = $FixtureSubsystem -eq "detached"
        compiledLauncherSha256 = (Get-FileHash -LiteralPath $launcherCopy).Hash
        productionCandidate = $candidate
        productionSourceLfSha256 = $hashes
        driverSha256 = (Get-FileHash -LiteralPath $driver).Hash
        fixtureSha256 = $digest
        fixtureImageSourceSha256 = (Get-FileHash -LiteralPath $imageCopy).Hash
        publisherCheck = 'omitted in disposable fixture-only source copy'
        testDescriptorSha256 = (Get-FileHash -LiteralPath $descriptorFile).Hash
    } | ConvertTo-Json | Set-Content (Join-Path $receipts.FullName 'build.json')
    $pwsh = (Get-Command pwsh -CommandType Application -TotalCount 1).Source
    $test = Start-Process -FilePath $pwsh -ArgumentList "-NoProfile -File `"$runner`" -ProofDirectory `"$($stage.FullName)`" -UserSid $($user.SID.Value)" `
        -WorkingDirectory $stage.FullName -Credential ([pscredential]::new(".\$($user.Name)", $password)) -LoadUserProfile -PassThru `
        -RedirectStandardOutput (Join-Path $receipts.FullName 'proof.log') `
        -RedirectStandardError (Join-Path $receipts.FullName 'proof-errors.log')
    if (!$test.WaitForExit(180000)) { throw 'Hosted launcher proof timed out.' }
    Get-Content (Join-Path $receipts.FullName 'proof.log')
    if ($test.ExitCode -ne 0) {
        Get-Content (Join-Path $receipts.FullName 'proof-errors.log')
        throw "Hosted launcher proof failed with exit $($test.ExitCode)."
    }
    foreach ($check in @('exact unsigned fixture admitted', 'writable copy refused mutation', 'cancel with scoped', 'eof with scoped', 'abrupt with scoped', 'single-refusal with scoped', 'tree-refusal with scoped')) {
        if (!(Select-String -LiteralPath (Join-Path $receipts.FullName 'proof.log') -SimpleMatch "PASS $check" -Quiet)) {
            throw "Missing launcher proof receipt: $check"
        }
    }
} finally {
    if ($test -and !$test.HasExited) { $test.Kill($true); $null = $test.WaitForExit(10000) }
    if ($user) {
        try { Get-CimInstance Win32_UserProfile -Filter "SID='$($user.SID.Value)'" | Remove-CimInstance }
        finally { Remove-LocalUser -SID $user.SID }
    }
}
