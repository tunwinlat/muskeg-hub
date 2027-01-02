# Native provider isolation readiness

Windows and macOS setup and turns are unavailable. `supportsIsolation()` returns false
on both platforms, and `startNative()` enforces that gate itself. Do not change the
gate based on binary discovery, process groups, a shell policy, or mock tests.
The Windows broker is a synthetic fixture. Hosted local-installer QA uses a
separate unsigned peer to exercise endpoint and operation checks. The earlier
installed Settings QA used a build-time fixture overlay outside this branch.
Production helper packaging, installed-app handoff, isolation and vendor account
access still require acceptance.

The Windows service has an internal per-operation capability seam, but the
production binding returns no capability. A future producer must authenticate
the broker and its per-operation host-session grant, scope workspace and profile
access, enforce protected and private paths, and return an independently verified
drain result. Synthetic protocol fixtures do not establish any of those facts.
The in-process re-entry fence does not replace durable restart recovery.
Windows saved native session IDs are refused before launch until a broker can
attest that the session belongs to the same admitted scope and profile. Grants
must bind both the server-requested cwd and the broker-derived cwd, as well as
the current host-owned protected/private policy generation. Authority loss
revokes immediately; user cancellation gives the adapter a bounded interrupt.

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
The managed protocol probe takes its RPC working directory from its launcher.
The Linux launcher supplies its private `/tmp`; a future Windows launcher must
provide a valid scoped Windows directory and prove it belongs to the admitted
scope. This interface does not admit Windows execution.

### Loader and single-process vendor admission

The unrouted launcher starts in System32, supplies an explicit environment
and verifies the image-load mitigation policy on the suspended process. The
policy blocks remote and low-integrity-labeled images and prefers System32.
Windows can still search the executable directory and providers can load
modules and plug-ins by explicit path. Admission needs a protected managed
runtime directory, protection for any other permitted dependency roots,
and an exact-build module and plug-in inventory. Supply the staged workspace
over the provider protocol as a Windows path. Recovery remains read-only
and requires an authorized workspace and launch key. Product routing needs
durable key ownership and limits for retained scopes.
[Windows DLL search order](https://learn.microsoft.com/windows/win32/dlls/dynamic-link-library-search-order)
and [image-load policy](https://learn.microsoft.com/windows/desktop/api/winnt/ns-winnt-process_mitigation_image_load_policy)

Windows Server 2025 fixture QA at `b265dc520` confirmed a nonwritable System32
working directory, all three image-load policy bits and module paths limited
to the fixture executable and System32 through readiness. The same run
rechecked abnormal broker restart, durable receipt refusal cases and normal
single-process cancellation. The observations cover the exact unsigned
fixture and runner configuration. [Loader and restart QA](https://github.com/tunwinlat/muskeg-hub/actions/runs/52213175195)

The protected-runtime candidate requires a dedicated single-image directory
directly below the x64 Program Files known folder. It checks the pinned
ancestor, directory and executable ownership and write rights before
creating a process. The runtime directory and executable require protected
DACLs. Any additional directory entry refuses launch. This gives the initial
no-plugin workload a protected application DLL directory.
Windows Server 2025 QA at `a508ad81d` accepted the protected fixture and
refused a copy outside Program Files, a runtime directory writable by the
standard user, and a protected runtime directory containing an extra file.
It also repeated loader checks, abrupt broker restart and normal cancel.
[Protected runtime QA](https://github.com/tunwinlat/muskeg-hub/actions/runs/52213898038)

The product owner still needs an installer-owned staging and rollback policy
for versioned roots. Provider-controlled imports from workspace, profile or
OS configuration need a separate boundary. The initial workload should use
empty staged data and require a vendor-supported way to disable plug-ins,
hooks, subprocess tools, and autoupdate. If the vendor cannot do that,
qualify a separate execution contract before admitting its workload.
Signed-out probes also need isolated credential stores and verified denial
of network and privileged IPC access on the test image. A zero-capability
token and a protected executable directory alone do not qualify those
observations. [AppContainer isolation](https://learn.microsoft.com/windows/win32/secauthz/appcontainer-isolation)

- **Antigravity 1.6.4.** Google documents default single-process ACP and a
  separate process-per-session option. For the pinned Windows binary,
  qualify startup, ACP initialization, and the absolute scoped
  `session/new` working directory with a protected launch directory.
  Test whether shell hooks, local stdio MCP, browser tooling and self-update
  can be disabled for this workload. Windows Credential Manager access and
  isolation, and the browser-external login handoff, remain to be qualified.
  [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/)
  and [CLI authentication](https://antigravity.google/docs/install/?tab=cli)
- **Muse 1.5.5-R11585.1.** Meta documents `muse serve` over stdio, with the
  host returning a device verification URL and code for the client to
  present. Qualify the pinned Windows MSP handshake and scoped work
  directory, require the pinned schema fingerprint and account capability,
  and verify credential storage, cancellation and revocation. A bare text
  session still needs evidence that startup and normal operation work with
  child creation restricted. PowerShell and subprocess-backed features need
  a separately qualified workload contract.
  [Muse MSP wire guide](https://meta-models.github.io/muse-code-sdk/1.4/guides/msp-wire/),
  [device login](https://meta-models.github.io/muse-code-sdk/next/generated/msp/methods/account-loginstart/)
  and [Muse changelog](https://dev.meta.ai/docs/muse-code/changelog)

### Proposed product launch authorization

The host service issues a fresh, single-use launch ID after resolving the
authenticated connection to its active workspace attachment and verifying
the session and operation. A turn grant binds the actual chat session ID.
Settings operations bind the host-created operation ID and the initiating
attachment instead. Bind the Windows user SID, workspace ID, attachment
generation, session or Settings operation, allowed action, provider and
catalog revision. Paths, command lines and provider keys come from trusted
host state. The provider receives only its scoped workspace, profile and
protocol handles.

Persist a bounded operation record outside the provider's authority before
the broker prepares the scope. Use a host-to-broker private channel and
validate the record and current workspace generation before scope admission.
Use a short, configurable redemption deadline and separate setup operation
deadlines. Serialize redemption and revocation per ID. The broker holds the
process suspended, checks the grant again immediately before resume, and
consumes the ID once. Duplicate or expired requests fail closed. Cancel,
disconnect, attachment rotation, session or workspace closure, and policy
revocation invalidate the grant. If execution already began, use the held
job and leader handles to terminate it and report the drain outcome.

Restart invalidates all outstanding launch grants. Keep the operation key
only for authorized, read-only lookup of the native receipt. A matching busy
lease can be observed as active. A matching exclusive lease can be observed
as quarantined. Missing or stale evidence remains unknown. These statuses
carry no permission to adopt, relaunch or delete anything. Enforce
concurrency, allocation rate and retained-storage limits before starting
new work. The product owner must choose the operation deadlines, quotas,
and retention policy before routing.

Acceptance needs product tests for foreign workspace and session requests,
expiry and wrong-action refusal, duplicate redemption, revocation racing
resume, cancellation of an authorized running operation, host restart and
unavailable storage. The unrouted prototype in
[`windows-launch-grants.ts`](../../../../../../scripts/release/verify/windows-launch-grants.ts)
models those transitions with a synchronous resume callback and a bounded
synthetic receipt store. The restart test hands a saved receipt snapshot to
a new process and verifies read-only lookup and refusal to redeem any old ID.
Product wiring still needs an independently scheduled expiry sweep, a
durable authenticated store, a private broker channel, and a drain result
from the actual job and process handles.
Eight synthetic tests passed on Windows Server 2025 for candidate
`daf62f354`, including cancellation before and after the simulated resume,
workspace rotation, expiry during the final authorization check, a full or
unavailable store, and rejection of both unused and consumed IDs after
restart. [Windows launch grant QA](https://github.com/tunwinlat/muskeg-hub/actions/runs/52215021238)

#### Proposed defaults for a first rollout

| Control | Starting default | Tradeoff |
| --- | --- | --- |
| Grant redemption and pre-resume validation | 30 seconds, monotonic | Limits stale grants after slow startup or transport changes. Do bulk staging before issuance and require a fresh grant on timeout. |
| Operation after claim | 60 seconds for a status probe and 10 minutes for interactive login. Running turns use the existing session lifecycle and cancellation. | Separates bounded setup operations from turn duration. Status polling reads the current state without starting a new operation. |
| Cancellation | 10 seconds for native drain | Matches the current candidate and bounds the UI wait. An incomplete drain leaves the scope quarantined. |
| Concurrency and rate | One preparing or running launch per workspace, two per Windows user, and ten starts per user per minute | Limits resource pressure and bursts of failed admissions. Parallel workspace use is constrained on the same account. |
| Completed receipt rotation | Retain up to seven days, 256 completed entries, or 1 MiB per Windows user, whichever limit is reached first. Rotate the oldest completed metadata first. | Only a trusted completion report can make a receipt eligible for rotation. Recovery comes from unresolved evidence. Launch authority comes from the current in-memory grant, which is consumed or invalidated independently of receipt retention. |
| Unresolved and quarantined scopes | Budget separately, starting at 16 retained scopes or 512 MiB per user. Preserve identity and state until a trusted drain or separate recovery policy resolves them. | Refuse new allocations at this cap. Completed receipt rotation never releases a quarantine slot or removes data. |

These values are proposals. The prototype exercises count-based rotation
with configurable limits. Product retention by age and bytes, and durable
terminal-state transitions, still need implementation.
Windows QA ran 320 completed status probes during a 42-minute simulated
turn. The latest 256 completed receipts remained available. The active
turn, a missing-drain receipt and a quarantined receipt survived rotation.
The evicted launch ID could not be redeemed again.

#### Settings staging and rollback

Keep the desktop application and its Bun runtime per-user. A single Install
or Update click in Settings should ask the authorized host to select the
provider and pinned catalog release. The host sends one operation-bound
request to a fixed installer endpoint. UI input contains only provider and
action. Paths, executable arguments, URLs, trust policy, and writable
destinations come from installer-owned configuration.
[Windows installation contexts](https://learn.microsoft.com/windows/win32/msi/installation-context)

The proposed Windows handler requests consent only for that transaction.
On UAC cancellation, return a retryable state and leave the previous
activation intact. The installer creates a fresh, protected version
directory, rechecks the copied bytes, publisher and path identity, and
publishes an installer-owned active-version record only after validation.
Serialize updates per provider and compare the expected activation
generation at commit. If a reply is interrupted, Settings reads the
activation record and reports the observed version. It never resubmits the
request automatically. Existing jobs retain their pinned image and version.
[Windows UAC cancellation](https://learn.microsoft.com/windows/win32/api/shellapi/nf-shellapi-shellexecuteexw)
and [Windows file replacement](https://learn.microsoft.com/windows/win32/fileio/moving-and-replacing-files)

Rollback is bound to the exact failed activation. Reverify the retained
prior version and its current catalog admission before changing the
activation record. A revoked prior version leaves the provider unavailable.
The synthetic model uses byte digests and a generation-checked activation
record. Production still needs the owner's choice of fixed installer
endpoint and IPC authorization, authenticated catalog and rollback
authority, durable publication and recovery, and installed QA of real UAC
and supported Windows versions.
Windows Server 2025 ran 17 synthetic tests at `79315e1c4`. Both provider
fixtures installed and updated from a single request. The tests covered
simulated consent cancellation, same-size corruption, stale selection,
interruption before and after commit, rollback and revoked-prior refusal.
[Windows synthetic Settings installer QA](https://github.com/tunwinlat/muskeg-hub/actions/runs/52215842523)

#### Durable installer and recovery prototype

The proposed Windows boundary is a fixed, signed, installer-owned helper
invoked once per operation. The desktop stays per-user. The host verifies
the installed helper's path, signer and pinned image identity, then sends
only an opaque operation ID over a private local channel. The helper binds
that ID to the authenticated local Windows user, active workspace, session
and attachment, action, expiry, immutable catalog release and expected
activation nonce. It obtains consent for that operation and closes the
channel and privilege scope at the end. A remote caller or a caller
supplying its own path, executable, download URL or trust policy has no
authority to invoke it. [Windows UAC](https://learn.microsoft.com/windows/security/application-security/application-control/user-account-control/architecture)

The non-elevated Node fixture names the fixed helper identity and models
publisher and consent verification with injected checks. It uses a
dedicated SQLite profile with a full-synchronous rollback journal. Staged
fixture bytes are stored in the database, and one transaction publishes the
activation nonce, exact immediate predecessor, and health state. Readers
treat a committed activation awaiting health as unavailable. A process
crash before commit leaves the previous activation. A crash after commit
keeps the new nonce and requires a second authorization before rollback.
This verifies helper-process interruption. Power-loss guarantees and
protected filesystem publication need separate installed QA.
[SQLite atomic commit](https://sqlite.org/atomiccommit.html)

Rollback during health is limited to that helper's consent, exact activation
nonce and immediate predecessor. It rechecks the predecessor's digest,
publisher-verifier result and current catalog admission before selection.
A later rollback needs a fresh locally authorized operation and new
consent. The fixture cleans only the uncommitted stage row belonging to an
exact helper whose exit the supervisor observed. It preserves committed
and predecessor rows, unrelated stages, and ambiguous evidence. The
production filesystem cleanup design still needs an identity-bound handle
check and a protected stage root before any file removal.

The durable receipt fixture enforces independent unresolved and completed
budgets. Only completed metadata rotates by age, serialized payload bytes
or count, in an SQLite transaction. Unresolved and quarantined records
retain their own quota and cannot be evicted by completed work. Approval
of the production age, byte and count limits, database ownership and
physical disk accounting remains a product decision. Receipt retention
never creates launch authority.

The remaining Windows 11 acceptance requires the installed signed helper,
real UAC consent and cancellation, protected publication and rollback, and
authorized broker launch and drain on supported builds. The prototype
workflow exercises disposable synthetic profiles and fixture-only process
interruption on Windows Server 2025. The PR workflow runs both the earlier
simulation and the durable suites. Candidate `63dcaed07` passed all 23 tests.
The runner killed independent helpers during an open activation transaction
and after publication. It verified cleanup, fresh-consent rollback, stale
nonce refusal and completed receipt rotation across process boundaries.
[Windows durable Settings QA](https://github.com/tunwinlat/muskeg-hub/actions/runs/52217605914)

#### Windows desktop client and local helper contract

The per-window Electron main transport handles Windows installer actions
only for a managed window attached to the embedded server and its current
workspace. It uses the window's opaque host and attachment generation to
bind requests, and mints a fresh request ID and one operation ID per
install or update. Status and cancellation use the owning operation's
channel. The renderer supplies only the provider, action and existing
attachment token. The installer channel takes no paths, commands, remote
addresses, payload locations or credentials. The existing workspace RPC
continues to handle remote native setup and Linux provider flows.

The native peer check uses the kernel's named-pipe client PID and session,
the held process handle, and both Windows token user SIDs and authentication
logon IDs. The future packaged bridge must create the first private pipe
instance with remote clients refused and a restrictive DACL. It must obtain
the expected process handle only after admitting the installed helper's
pinned digest, publisher and protected path. The helper independently
authorizes the desktop endpoint and local operation before requesting
consent. A handle/PID match alone cannot establish publisher trust.
[Named-pipe security](https://learn.microsoft.com/windows/win32/ipc/named-pipe-security-and-access-rights)

Workspace change, window disposal or pipe loss retires the connection.
The client correlates replies by request, operation, provider and workspace
binding. A new peer receives read-only status until a new explicit
operation is authorized. The packaged connector currently has no approved
helper identity and reports installer unavailable. The compiled bridge
and peer under the release verification scripts are Windows QA fixtures
outside the application resource layout.
Windows Server 2025 QA compiled the native peer check with MSVC \`/W4 /WX\`
and exercised the expected peer, wrong PID, mismatched workspace,
cancellation, workspace invalidation and read-only recovery after restart.
[Local installer QA](https://github.com/tunwinlat/muskeg-hub/actions/runs/52218928450)

Before wired admission, the owner must supply the signed helper and
protected installation and pinning policy, qualify two-way IPC and the
consented transaction across Windows 11 UAC, and decide whether an
alternate administrator logon is supported. The current peer check
requires the same Windows user and logon. Installed QA must also cover
workspace revocation, durable publication and rollback, and real
cancellation. Live provider routes remain gated.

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

Linux account and model probes, including the preflight for login, run in Bubblewrap
with an empty temporary working directory, the selected vendor profile and runtime
files. Only authorized Muse device login creates missing owner-only configuration
and data directories. Existing Muse directory paths must be owned by the host
user, free of symlink components beneath the home path, and protected against
group and other access at the bound leaves. A fresh confined process must confirm
account and models after the login child drains. Preserve a failed probe as a failure.
An explicitly authorized local Antigravity browser login uses a direct child to access
desktop credential services. Retirement signals that direct child; descendant cleanup
requires separate qualification.

Poll, cancel and authorization-code submission require the same owner and login ID.
An expired or cancelled login keeps its provider slot until its setup processes close.
Terminal status is available to its owner from an in-memory cache for up to five
minutes, capped at 32 results per provider. Challenges and submitted codes are excluded
from that cache. A terminal receipt can be read while a different login runs.
