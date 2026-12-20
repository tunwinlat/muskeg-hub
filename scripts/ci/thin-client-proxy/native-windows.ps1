param(
  [Parameter(Mandatory)][ValidateSet('Save', 'Direct', 'Pac', 'Restore', 'Verify')][string]$Action,
  [Parameter(Mandatory)][string]$Snapshot,
  [string]$PacUrl
)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_OS -ne 'Windows') {
  throw 'Requires an isolated GitHub-hosted Windows runner'
}

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class FixtureProxy {
    [StructLayout(LayoutKind.Sequential)]
    struct Option {
        public int Id;
        public IntPtr Value;
        // The native union is pointer-sized on the x64 runner.
    }

    [StructLayout(LayoutKind.Sequential)]
    struct OptionList {
        public int Size;
        public IntPtr Connection;
        public int Count;
        public int Error;
        public IntPtr Options;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProxyConfig {
        public int AutoDetect;
        public IntPtr Pac, Proxy, Bypass;
    }

    [DllImport("wininet.dll", EntryPoint = "InternetSetOptionW", SetLastError = true)]
    static extern bool InternetSetOption(IntPtr handle, int option, IntPtr buffer, int size);

    [DllImport("winhttp.dll", SetLastError = true)]
    static extern bool WinHttpGetIEProxyConfigForCurrentUser(out ProxyConfig config);

    [DllImport("kernel32.dll")]
    static extern IntPtr GlobalFree(IntPtr pointer);

    public static string[] Read() {
        ProxyConfig config;
        if (!WinHttpGetIEProxyConfigForCurrentUser(out config))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            return new [] { config.AutoDetect == 0 ? "off" : "on", Marshal.PtrToStringUni(config.Pac),
                Marshal.PtrToStringUni(config.Proxy), Marshal.PtrToStringUni(config.Bypass) };
        } finally {
            foreach (IntPtr pointer in new [] { config.Pac, config.Proxy, config.Bypass })
                if (pointer != IntPtr.Zero) GlobalFree(pointer);
        }
    }

    public static void Refresh() {
        // INTERNET_OPTION_SETTINGS_CHANGED / INTERNET_OPTION_REFRESH.
        foreach (int option in new [] { 39, 37 })
            if (!InternetSetOption(IntPtr.Zero, option, IntPtr.Zero, 0))
                throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public static void Set(string pac) {
        if (IntPtr.Size != 8) throw new PlatformNotSupportedException("Requires x64");
        int size = Marshal.SizeOf(typeof(Option));
        IntPtr options = Marshal.AllocHGlobal(2 * size);
        IntPtr url = Marshal.StringToHGlobalUni(pac);
        IntPtr buffer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(OptionList)));
        try {
            // INTERNET_PER_CONN_FLAGS: DIRECT, optionally AUTO_PROXY_URL; WPAD and fixed proxy off.
            Marshal.StructureToPtr(new Option { Id = 1, Value = new IntPtr(pac.Length == 0 ? 1 : 5) }, options, false);
            Marshal.StructureToPtr(new Option { Id = 4, Value = url }, IntPtr.Add(options, size), false);
            OptionList list = new OptionList {
                Size = Marshal.SizeOf(typeof(OptionList)), Count = 2, Options = options
            };
            Marshal.StructureToPtr(list, buffer, false);
            // INTERNET_OPTION_PER_CONNECTION_OPTION, null connection means default LAN.
            if (!InternetSetOption(IntPtr.Zero, 75, buffer, list.Size))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            Refresh();
        } finally {
            Marshal.FreeHGlobal(buffer);
            Marshal.FreeHGlobal(url);
            Marshal.FreeHGlobal(options);
        }
    }
}
'@

$internet = 'Software\Microsoft\Windows\CurrentVersion\Internet Settings'
$paths = @($internet, "$internet\Connections")
function Get-RegistryState {
  foreach ($path in $paths) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path)
    try {
      $values = @()
      if ($null -ne $key) {
        $values = @(foreach ($name in ($key.GetValueNames() | Sort-Object)) {
          [pscustomobject]@{
            Name = $name
            Kind = [int]$key.GetValueKind($name)
            Data = $key.GetValue($name, $null, 'DoNotExpandEnvironmentNames')
          }
        })
      }
      [pscustomobject]@{ Path = $path; Exists = $null -ne $key; Values = $values }
    } finally {
      if ($null -ne $key) { $key.Dispose() }
    }
  }
}
function Convert-State($state) {
  ConvertTo-Json -InputObject $state -Depth 10 -Compress
}

switch ($Action) {
  Save {
    $registry = @(Get-RegistryState)
    if ($registry.Where({ -not $_.Exists }).Count -gt 0) { throw 'Expected existing runner proxy keys' }
    @{ Registry = $registry; Native = [FixtureProxy]::Read() } | Export-Clixml -LiteralPath $Snapshot
  }
  { $_ -in 'Direct', 'Pac' } {
    $url = ''
    if ($Action -eq 'Pac') {
      if ($PacUrl -notmatch '\Ahttp://127\.0\.0\.1:[0-9]{1,5}/native\.pac\z') { throw 'Expected loopback PAC URL' }
      $url = $PacUrl
    }
    [FixtureProxy]::Set($url)
    $native = [FixtureProxy]::Read()
    if ($native[0] -ne 'off' -or [string]$native[1] -cne $url -or $native[2]) {
      throw 'WinHTTP does not report the expected per-user configuration'
    }
    Write-Output "WinHTTP per-user readback: $Action, WPAD off, static proxy off"
  }
  Restore {
    $saved = Import-Clixml -LiteralPath $Snapshot
    $current = @(Get-RegistryState)
    foreach ($original in $saved.Registry) {
      $actual = $current | Where-Object Path -eq $original.Path
      $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($original.Path, $true)
      try {
        foreach ($entry in $actual.Values) {
          if ($entry.Name -notin $original.Values.Name) { $key.DeleteValue($entry.Name) }
        }
        foreach ($entry in $original.Values) {
          $actualValue = $actual.Values | Where-Object Name -eq $entry.Name
          if ((Convert-State $entry) -ceq (Convert-State $actualValue)) { continue }
          $data = switch ($entry.Kind) {
            3 { ,([byte[]]$entry.Data) }
            7 { ,([string[]]$entry.Data) }
            default { $entry.Data }
          }
          $key.SetValue($entry.Name, $data, [Microsoft.Win32.RegistryValueKind]$entry.Kind)
        }
      } finally {
        $key.Dispose()
      }
    }
    [FixtureProxy]::Refresh()
  }
  Verify {
    $saved = Import-Clixml -LiteralPath $Snapshot
    if ((Convert-State @(Get-RegistryState)) -cne (Convert-State $saved.Registry) -or
        (Convert-State ([FixtureProxy]::Read())) -cne (Convert-State $saved.Native)) {
      throw 'Restored registry values or WinHTTP effective settings differ from the snapshot'
    }
    Write-Output 'Fresh process verified exact proxy registry and effective WinHTTP restoration'
  }
}
