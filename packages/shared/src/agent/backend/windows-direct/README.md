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
ownership and provider command routing. The isolated runtime remains a separate
path.

Codex, Antigravity, and Muse are eligible for direct Standard Private on the
embedded Windows desktop with explicit local Execute selection, PIN unlock,
provider-specific consent, and an exact live grant. The server requires a
durable one-use claim before starting a fresh provider thread or session for
the first turn. Muskeg Hub sends no Hub history or imported context, saves no
reusable provider session ID, and never automatically downgrades the turn.

The PIN controls visibility in Muskeg Hub. The provider runs under the local
OS user with its native profile and permissions. It may use existing provider
history and configured extensions such as hooks and MCP servers, and may
retain the conversation locally or with the provider. Muse currently keeps
its no-session-log settings as an implementation detail.

The [Windows job contract](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
describes membership and close behavior. The hosted fixture uses a disposable
standard user and tests the same native launcher with real pipes and a
synthetic process tree.
