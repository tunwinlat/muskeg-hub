# Native agent launch on macOS

Antigravity and Muse are unavailable on a macOS execution host. Keep setup, login,
model discovery, installer smoke launches and turns behind the host capability
check. Artifact metadata may be inspected without executing vendor code. A Mac
client can use a supported remote workspace host through its existing connection.

## Containment decision

The Linux launcher applies Bubblewrap before starting the vendor executable.
Codex's tool sandbox depends on Codex accepting and reporting its own permission
profile. macOS Electron renderer sandboxing and Hardened Runtime provide different
protections. None supplies an external containment contract for this launch path.
Apple deprecates `sandbox-exec` and `sandbox_init`, and its developer support says
the custom profile language is undocumented for third parties.
[Apple Developer Technical Support](https://developer.apple.com/forums/thread/661939)

Investigate a separately signed App Sandbox broker with a contained vendor
process and standard-I/O transport. Apple documents inheritance for a packaged,
signed helper. Inheritance carries static entitlements; claims acquired by an
app after launch, such as a user-selected workspace, require explicit access
transfer or mediation. Prove the exact workspace grant reaches the vendor and
its tools without granting the host home or other Hub data. Keep vendor
artifacts intact and verify that the official signing identity, package layout
and loader requirements work with the broker. If that requires a differently
signed helper, obtain a vendor-supported distribution path first.
[Embedding a command-line tool](https://developer.apple.com/documentation/xcode/embedding-a-helper-tool-in-a-sandboxed-app)
[Sandbox entitlement inheritance](https://developer.apple.com/library/archive/documentation/Miscellaneous/Reference/EntitlementKeyReference/Chapters/EnablingAppSandbox.html)

## Acceptance baseline

Start fixture work on macOS 15 on native arm64 and native x86_64, then repeat on
the current supported macOS release for both architectures. macOS 15 is a
proposed test floor. The eventual minimum also depends on the selected vendor
artifacts and their dependencies. Start with Execute-mode single-user ordinary
sessions only, following the current Linux turn admission rules.
[GitHub-hosted macOS runner labels](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)

- Inspect the exact executable and bundled libraries with `lipo -archs`,
  `vtool -show-build` and `otool -L`. Check executable permissions, package
  layout, vendor signature and designated requirement, and Gatekeeper
  assessment for quarantined distribution, as applicable. Verify the broker's
  entitlements on the packaged app and reject unusable images before activation.
  Keep Rosetta out of the native architecture acceptance runs. Use the
  architecture-specific Muse standalone artifact, bounded staging on disk and
  no elevated install. Preserve quarantine. A matching manifest digest alone
  cannot establish Developer ID, notarization or Gatekeeper acceptance.
  [Apple distribution signing](https://developer.apple.com/documentation/xcode/creating-distribution-signed-code-for-the-mac/)
- Use disposable real files and synthetic secrets. Prove that both the agent
  process and a tool descendant can use the intended workspace but cannot
  read or write unrelated home files, synthetic Hub credentials, sibling
  workspaces, or private folders. Exercise a symlink, an aliased protected file,
  an inherited descriptor, and overlapping workspace grants. Verify that host
  IPC and GUI services do not extend the grant.
- Use the same sandbox identity for signed-out status, sign-in, model discovery
  and turns. Test persistence across restarts and upgrades with a disposable
  keychain item, using the vendor's actual keychain model when known. A
  file-based keychain ACL and a data protection keychain access group have
  different signing rules. For browser login, use the trusted UI only for
  a validated vendor URL and verify callback delivery, expiry and
  cancellation on local and remote workspaces.
  [Apple's macOS keychain technical note](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains)
- Use disposable CLI fixtures that spawn descendants and keep their I/O open.
  Verify Stop, timeout, parent loss and failed setup or update leave no
  running descendants. A process group and the current `retire` routine
  alone cannot establish this for detached descendants.
- Run the refusal test on both CI runner architectures. Separately exercise
  a signed packaged app with disposable fixtures for clean install, upgrade,
  failed update recovery, launch, and denial. The existing release workflow
  targets arm64. The manual x64 packaging path needs its own packaged receipt.

The regression test in this directory uses stand-in executables and overrides
the platform and architecture in an isolated process. It verifies refusal
through the shared launcher and service. The native macOS containment,
credential, descendant and packaged checks above remain pending.
