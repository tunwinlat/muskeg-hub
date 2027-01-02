# Direct Windows provider runtime

The embedded desktop must issue a current server-owned grant for the provider,
operation, attachment and workspace. A turn also binds the owning Hub session
and the server's privacy and policy generation. Desktop settings separately
approve a canonical provider executable and fingerprint for the local host.
Changing or removing that approval invalidates the earlier runtime identity.

Direct providers run at medium integrity in the interactive Windows session.
The packaged launcher pins the local vendor path and file, checks its approved
SHA-256, and starts a suspended process with only the three standard pipe
handles. The vendor starts in the system directory and receives the authorized
workspace over its own protocol. The fixed commands are Codex
`app-server --listen stdio://`, Antigravity `acp`, and Muse `serve`. A job owns
the process and its ordinary descendants. It closes on launcher exit and drains
after the vendor or embedded desktop exits. OS-managed applications launched
outside the job, such as an external browser, follow their own lifecycle.

Direct mode uses each provider's native approvals and safeguards. The parent
copies an allowlist of host environment values. Provider credentials belong to
the vendor's normal auth path. A same-user CLI can still open files outside its
workspace, including unencrypted session files. This path supplies process
ownership and provider command routing. Standard Private requires separate
server permission and an attested ephemeral provider session. The isolated
runtime remains a separate path.

The [Windows job contract](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects)
describes membership and close behavior. The hosted fixture lowers the
disposable runner token and tests the same native launcher with real pipes and
a synthetic process tree.
