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

A separately signed App Sandbox broker can launch a compatible, unmodified
command-line image with inherited static restrictions outside the Mac App Store.
Check the exact vendor images and their helper launch chain first. A child with
an App Sandbox entitlement that requests a fresh sandbox can fail at exec.
Preserve the vendor signature, quarantine and package layout. Verify designated
requirements and loader dependencies on each architecture. Stage executable
images in the broker's permitted container. A user-selected workspace grant
does not confer execution rights for arbitrary programs stored there.
[Apple DTS on child process inheritance](https://developer.apple.com/forums/thread/747499)
[Apple's file access and bookmark API](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox)

Three requirements block activation on both architectures:

- **Workspace grant.** A user-selected folder is a dynamic grant. Setting the
  child's working directory and passing stdio pipes does not transfer that grant.
  Apple's bookmark handoff requires the receiving process to use the
  security-scoped URL. This integration has no vendor protocol to accept that
  grant and convey it to arbitrary tool descendants. An authenticated XPC broker
  could receive the bookmark and mediate operations, but that would require a
  vendor tool interface covering every workspace operation, including delegated
  shell execution. A staged workspace copy would change existing turn semantics.
  [Sandbox entitlement inheritance](https://developer.apple.com/library/archive/documentation/Miscellaneous/Reference/EntitlementKeyReference/Chapters/EnablingAppSandbox.html)
  [Apple's file access and bookmark API](https://developer.apple.com/documentation/security/accessing-files-from-the-macos-app-sandbox)
- **Credential scope.** A broker cannot lend its data protection Keychain access
  groups to a vendor executable. The vendor's signed, provisioned access groups
  control that path. File-based items instead rely on their own ACLs. Establish
  each vendor's supported credential location, the privileges needed for
  sign-in and turns, and whether spawned tools share a readable vendor profile.
  A temporary HOME alone is insufficient evidence of Keychain isolation.
  [Apple's macOS Keychain technical note](https://developer.apple.com/documentation/technotes/tn3137-on-mac-keychains)
- **Lifetime.** Stdio pipes support the provider protocol and close independently
  of tool lifetime. Retiring the direct CLI cannot account for descendants that
  detach or keep pipe descriptors. The documented launchd process-group cleanup
  covers members of that group. A valid boundary must either keep descendants
  within its lifetime or prevent independent tool execution and broker it.
  [Apple's launchd.plist manual](https://github.com/apple-oss-distributions/launchd/blob/main/man/launchd.plist.5)

Ask both vendors for a supported way to grant workspace access and broker all
tool launches under a revocable lifetime, plus their credential requirements for
the exact Darwin artifacts. A separate disposable VM can provide a guest lifetime
and a guest credential context, but it would be a different execution target
with separate workspace-sharing and packaging requirements.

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
through the shared launcher, setup and turn service, installer admission, and
both installer probes. The native macOS containment, credential, descendant and
packaged checks above remain pending.
