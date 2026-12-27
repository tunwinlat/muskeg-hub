# Native provider isolation readiness

Windows and macOS setup and turns are unavailable. `supportsIsolation()` returns false
on both platforms, and `startNative()` enforces that gate itself. Do not change the
gate based on binary discovery, process groups, a shell policy, or mock tests.
The Windows broker is a synthetic fixture, not a vendor launcher. A separate
build-time Settings QA overlay substitutes host bindings to exercise the real
Settings service and installer with synthetic providers; neither fixture proves
production isolation, vendor compatibility, or safe account access.

## Windows implementation gate

Offline checks of the pinned Windows x64 downloads found that Google Antigravity
CLI **1.6.4** and Meta Muse Code **1.5.5-R11585.1** matched their vendor manifest
digests and catalog sizes, with Authenticode signatures verified using Linux
`osslsigncode` (Google LLC and Meta Platforms, Inc., respectively). This is
reference evidence, not native Windows admission. Before any vendor operation,
verify the full-file pinned digest and architecture, evaluate
[WinVerifyTrust](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust)
with an explicit revocation policy and the expected per-provider publisher, and
bind the verified image to the process actually launched. Prove the Windows
isolation, login, cancellation and installed-runtime gates below. For Muse, also
verify the release's served MSP schema fingerprint before account operations;
the observed 1.5.5-R11585.1 fingerprint is
`sha256:3021e84b1e324a9e5b68e24ad3434460aaee7c2c767f0bfe8fc862901f4b54d1`.
See the vendor's [fingerprint handling guidance](https://meta-models.github.io/muse-code-sdk/next/cookbook/handle-a-fingerprint-mismatch/),
[Muse account protocol](https://meta-models.github.io/muse-code-sdk/next/generated/msp/methods/account-loginstart/),
and [Google CLI setup](https://antigravity.google/docs/getting-started/?app=antigravity&tab=cli).

Windows Server 2025 x64 [trust-policy probe 52041694760](https://github.com/tunwinlat/muskeg-hub/actions/runs/52041694760) validated both exact
pinned publisher signatures with chain revocation checks excluding the root;
production must still verify each activation and bind the launched image.
The managed protocol probe currently supplies `/tmp` as its RPC working
directory; a real Windows host must provide a valid, scoped Windows directory.

A native launcher must create the provider in an AppContainer with only the required
filesystem and network access, and place it in an unnamed Job Object at creation.
The job must kill on close, prevent breakaway and restrict inherited handles. The
launcher must fail before execution if any protection cannot be established. Profile
and executable ACLs, reparse points and protected paths need verification; elevated
and service contexts stay unavailable without separate evidence. Cancellation, parent
death and descendants need installed-app tests on Windows, including attempts to read
protected data and escape the job. Vendor login and profile access must work inside
the same boundary. A job object alone does not enforce filesystem isolation.

## macOS implementation gate

A signed App Sandbox helper or XPC service needs scoped project access, a separate
vendor profile and an explicit Keychain boundary. Verify actual vendor login and
runtime compatibility, protected paths, inherited access, cancellation and detached
descendant cleanup on macOS. The helper's signing, entitlements, packaging and update
path must be tested in the installed application. `sandbox-exec` and process groups
alone do not meet this gate.

## Linux setup follow-up

Managed version and protocol probes run in Bubblewrap with `--unshare-all` and a
temporary working directory. On Linux x64, remote Antigravity login requires the pinned
1.6.4 managed runtime, verifies its extracted executable through an open descriptor,
and launches it in Bubblewrap without the ambient session D-Bus environment.

Ordinary local interactive Antigravity and Muse status and login start the vendor as a
direct child in a temporary working directory. The isolation capability check does not
confine these setup processes. A setup sandbox must expose only
an ephemeral working directory, the selected vendor profile and necessary runtime
files, while keeping Hub config, other profiles and protected paths inaccessible. The
turn sandbox cannot simply be reused: setup may require browser or desktop integration,
and forwarding display, session bus or runtime sockets can grant broader host access.
Determine each vendor's supported device/browser flow and minimal socket access before
granting it; otherwise refuse setup with remote Linux guidance. Test login, status,
cancellation and descendant cleanup with fake providers before live account testing.
Retirement currently signals the direct child; prove descendant cleanup separately.
