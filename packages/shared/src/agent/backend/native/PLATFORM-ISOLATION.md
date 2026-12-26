# Native provider isolation readiness

Windows and macOS setup and turns are unavailable. `supportsIsolation()` returns false
on both platforms, and `startNative()` enforces that gate itself. Do not change the
gate based on binary discovery, process groups, a shell policy, or mock tests.

## Windows implementation gate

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

The current setup path launches the vendor executable directly in a temporary working
directory. The capability check does not confine it. A setup sandbox must expose only
an ephemeral working directory, the selected vendor profile and necessary runtime
files, while keeping Hub config, other profiles and protected paths inaccessible. The
turn sandbox cannot simply be reused: setup may require browser or desktop integration,
and forwarding display, session bus or runtime sockets can grant broader host access.
Determine each vendor's supported device/browser flow and minimal socket access before
granting it; otherwise refuse setup with remote Linux guidance. Test login, status,
cancellation and descendant cleanup with fake providers before live account testing.
Retirement currently signals the direct child; prove descendant cleanup separately.
