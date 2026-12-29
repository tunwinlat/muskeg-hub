param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Output,
    [string[]]$Libraries = @()
)

$ErrorActionPreference = "Stop"
if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne "X64" -or
    [Environment]::OSVersion.Platform -ne "Win32NT") {
    throw "This build requires a Windows x64 host."
}

$Source = (Resolve-Path -LiteralPath $Source).Path
$Output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$install = & $vswhere -latest -products "*" -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if ($LASTEXITCODE -ne 0 -or -not $install) {
    throw "Install Visual Studio Build Tools with the x64 C++ tools and Windows SDK."
}

# Select the native x64 compiler and SDK.
$devShell = Join-Path $install "Common7\Tools\Launch-VsDevShell.ps1"
& $devShell -Arch amd64 -HostArch amd64 -SkipAutomaticLocation
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Output) | Out-Null
$object = [IO.Path]::ChangeExtension($Output, ".obj")
try {
    & cl.exe /nologo /std:c++17 /EHsc /W4 /WX /MT /O2 /DUNICODE /D_UNICODE "/Fo$object" "/Fe$Output" $Source /link /MACHINE:X64 /Brepro @Libraries
    if ($LASTEXITCODE -ne 0) { throw "MSVC failed to build the Windows x64 executable." }
} finally {
    if (Test-Path -LiteralPath $object) { Remove-Item -LiteralPath $object }
}
