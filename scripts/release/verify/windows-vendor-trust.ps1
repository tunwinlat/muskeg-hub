param([Parameter(Mandatory)][ValidateSet('antigravity', 'muse')][string]$Provider)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$pins = @{
    antigravity = @{
        Version = '1.6.4'
        URL = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.4-4620199824064512/windows-x64/cli_windows_x64.exe'
        Size = 335365632
        Algorithm = 'SHA512'
        Digest = '23a63ac81eac53b55b62f41638b684a38c80a961a875999e71a14279e6e338582264a270c1fa09871006522839c3af8dd1e22a980f14e6e6728c90fced14bb2c'
        Publisher = 'Google LLC'
        Serial = '0B50CF246B263EFD85A729315158F3FF'
    }
    muse = @{
        Version = '1.5.5-R11585.1'
        URL = 'https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.5.5-R11585.1&file=muse-x86-windows.exe'
        Size = 424959224
        Algorithm = 'SHA256'
        Digest = '99312f8592c9cc94ff487e289b81b4828487a3832cbc926ccb214e3dec9445a4'
        Publisher = 'Meta Platforms, Inc.'
        Serial = '0A102AB49557BD2987D5D20CCAB10C93'
    }
}
$pin = $pins[$Provider]
$receiptDir = Join-Path $env:RUNNER_TEMP 'windows-vendor-trust'
$null = New-Item -ItemType Directory -Force $receiptDir
$stage = New-Item -ItemType Directory (Join-Path $env:RUNNER_TEMP ([Guid]::NewGuid().ToString()))
$payload = Join-Path $stage.FullName 'vendor.exe'
$receipt = [ordered]@{
    provider = $Provider
    version = $pin.Version
    source = $pin.URL
    revision = $env:GITHUB_SHA
    runId = $env:GITHUB_RUN_ID
    windowsVersion = [Environment]::OSVersion.VersionString
    expectedSize = $pin.Size
    hashAlgorithm = $pin.Algorithm
    expectedDigest = $pin.Digest
    winVerifyTrustRevocation = 'WTD_REVOKE_WHOLECHAIN and WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT; network retrieval permitted'
    outcome = 'failed'
}

try {
    $receipt.stage = 'download'
    $receipt.httpStatus = & curl.exe --silent --show-error --fail --location --proto '=https' --proto-redir '=https' --max-time 240 --max-filesize $pin.Size --output $payload --write-out '%{http_code}' $pin.URL
    if ($LASTEXITCODE -ne 0 -or $receipt.httpStatus -ne '200') {
        throw "HTTPS download failed with curl exit $LASTEXITCODE and HTTP $($receipt.httpStatus)."
    }

    $receipt.stage = 'integrity'
    # Deny concurrent writes and deletion for the duration of the verification.
    $file = [IO.File]::Open($payload, 'Open', 'Read', 'Read')
    try {
        $receipt.size = $file.Length
        if ($file.Length -ne $pin.Size) { throw 'Unexpected file size.' }
        $receipt.digest = (Get-FileHash -InputStream $file -Algorithm $pin.Algorithm).Hash.ToLowerInvariant()
        if ($receipt.digest -cne $pin.Digest) { throw 'Unexpected file digest.' }

        $receipt.stage = 'pe'
        $file.Position = 0
        $reader = [IO.BinaryReader]::new($file, [Text.Encoding]::UTF8, $true)
        try {
            if ($reader.ReadUInt16() -ne 0x5a4d) { throw 'Missing DOS header.' }
            $file.Position = 0x3c
            $file.Position = $reader.ReadUInt32()
            if ($reader.ReadUInt32() -ne 0x4550) { throw 'Missing PE header.' }
            $receipt.machine = '0x{0:x4}' -f $reader.ReadUInt16()
            $file.Position += 18
            $receipt.optionalHeaderMagic = '0x{0:x4}' -f $reader.ReadUInt16()
            if ($receipt.machine -cne '0x8664' -or $receipt.optionalHeaderMagic -cne '0x020b') {
                throw 'Unexpected PE machine or format.'
            }
        } finally {
            $reader.Dispose()
        }

        $receipt.stage = 'authenticode'
        $signature = Get-AuthenticodeSignature -LiteralPath $payload
        $receipt.authenticodeStatus = [string]$signature.Status
        $receipt.authenticodeMessage = $signature.StatusMessage
        $receipt.signatureType = [string]$signature.SignatureType
        if ($signature.SignerCertificate) {
            $leaf = $signature.SignerCertificate
            $receipt.publisher = $leaf.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
            $receipt.subject = $leaf.Subject
            $receipt.issuer = $leaf.Issuer
            $receipt.serial = $leaf.SerialNumber
            $receipt.thumbprint = $leaf.Thumbprint
        }
        $receipt.timestampSubject = $signature.TimeStamperCertificate.Subject

        $receipt.stage = 'winverifytrust'
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class PinnedFileTrust
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct FileInfo
    {
        public uint Size;
        [MarshalAs(UnmanagedType.LPWStr)] public string Path;
        public IntPtr FileHandle;
        public IntPtr Subject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TrustData
    {
        public uint Size;
        public IntPtr PolicyCallbackData;
        public IntPtr SipClientData;
        public uint UIChoice;
        public uint RevocationChecks;
        public uint UnionChoice;
        public IntPtr File;
        public uint StateAction;
        public IntPtr StateData;
        public IntPtr UrlReference;
        public uint ProviderFlags;
        public uint UIContext;
        public IntPtr SignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern uint WinVerifyTrust(IntPtr hwnd, ref Guid policy, ref TrustData data);

    public static uint Verify(string path, IntPtr handle)
    {
        var policy = new Guid("00AAC56B-CD44-11D0-8CC2-00C04FC295EE");
        var file = new FileInfo {
            Size = (uint)Marshal.SizeOf<FileInfo>(), Path = path, FileHandle = handle
        };
        var buffer = Marshal.AllocHGlobal(Marshal.SizeOf<FileInfo>());
        try {
            Marshal.StructureToPtr(file, buffer, false);
            var data = new TrustData {
                Size = (uint)Marshal.SizeOf<TrustData>(),
                UIChoice = 2,          // WTD_UI_NONE
                RevocationChecks = 1,  // WTD_REVOKE_WHOLECHAIN
                UnionChoice = 1,       // WTD_CHOICE_FILE
                File = buffer,
                ProviderFlags = 0x80   // WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT
            };
            return WinVerifyTrust(new IntPtr(-1), ref policy, ref data);
        } finally {
            Marshal.DestroyStructure<FileInfo>(buffer);
            Marshal.FreeHGlobal(buffer);
        }
    }
}
'@
        $file.Position = 0
        $result = [PinnedFileTrust]::Verify($payload, $file.SafeFileHandle.DangerousGetHandle())
        $receipt.winVerifyTrust = '0x{0:x8}' -f $result
        if ($result -ne 0) {
            $message = [Runtime.InteropServices.Marshal]::GetExceptionForHR(
                [BitConverter]::ToInt32([BitConverter]::GetBytes($result), 0)).Message
            throw "WinVerifyTrust returned $($receipt.winVerifyTrust). $message"
        }
        $receipt.stage = 'publisher'
        if ($receipt.authenticodeStatus -cne 'Valid' -or $receipt.signatureType -cne 'Authenticode' -or
            $receipt.publisher -cne $pin.Publisher -or $receipt.serial -cne $pin.Serial -or
            -not $receipt.timestampSubject) {
            throw 'Unexpected Authenticode status, signer or timestamp.'
        }
    } finally {
        $file.Dispose()
    }
    $receipt.stage = 'complete'
    $receipt.outcome = 'passed'
} catch {
    $receipt.error = $_.Exception.Message
    throw
} finally {
    $receipt | ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $receiptDir "$Provider.json")
    Remove-Item -LiteralPath $stage.FullName -Recurse -Force
}
