# Direct Windows provider runtime

The embedded desktop must issue a current server-owned grant for the provider,
operation, attachment and workspace. A turn also binds the owning Hub session
and the server's privacy and policy generation. Desktop settings separately
approve a canonical provider executable and fingerprint for the local host.
Changing or removing that approval invalidates the earlier runtime identity.
The issuer captures the advisory report's `providerIdentity` as the grant's
`approvalIdentity` and checks `isWindowsDirectApprovalIdentityCurrent` whenever
grant liveness is checked. Preparation rejects missing or changed identities.
Login polling and cancellation must use the original attachment and grant signals
and approval identity throughout all phases and retained results.

Direct providers run at medium integrity in the interactive Windows session.
The packaged launcher pins the local vendor path and file, checks its approved
SHA-256, and starts a suspended process with only the three standard pipe
handles. The vendor starts in the system directory and receives the authorized
workspace over its own protocol. The fixed commands are Codex
`app-server --listen stdio://`, Antigravity `acp`, and Muse `serve`. A job owns
the process and its ordinary descendants. It closes on launcher exit and drains
after the vendor or embedded desktop exits. OS-managed applications launched
outside the job, such as an external browser, follow their own lifecycle.
The parent checks authority synchronously before launch and each vendor protocol
write or received message. Stop closes the protocol and retires the job without
sending a graceful cancellation frame. Already queued bytes cannot be recalled.
The launcher pins the image bytes but does not check logical grant revocation
before resuming its suspended child; a revocation during that interval can
therefore occur after the parent's last pre-launch check.

Direct mode uses each provider's native approvals and safeguards. The parent
copies an allowlist of host environment values. Provider credentials belong to
the vendor's normal auth path. A same-user CLI can still open files outside its
workspace, including unencrypted session files. This path supplies process
ownership and provider command routing. Standard Private requires separate
server permission and an attested ephemeral provider session. The isolated
runtime remains a separate path.

Standard Private Codex is refused by both the serving guard and runtime capability
report pending Windows, managed-hook and approved inference-route qualification. Its experimental first-start
seam claims a server-owned one-use admission, requests a fresh ephemeral
isolated-tools thread, refuses approvals and resume, and disables hooks and
memory features. Before any prompt it requires the pinned response's fresh,
ephemeral, pathless, unparented thread, selected model and effective provider,
user reviewer, empty instruction sources and read-only, network-disabled policy.
Matching the returned provider to effective config does not bind that config or
account to the consent receipt. Provider and same-user retention are still possible.
Standard Private Antigravity remains unavailable: `session/new` with an empty
editor MCP list does not establish that configured MCP servers, hooks, or
automatic vendor context are absent. A process-per-session option alone does
not establish those controls.

The [Windows job contract](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
describes membership and close behavior. The hosted fixture uses a disposable
standard user and tests the same native launcher with real pipes and a
synthetic process tree.
