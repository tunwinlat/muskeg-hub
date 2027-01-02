# Windows synthetic broker contract

## Reserved empty-scope status operation

`StartStatusOperation` accepts an already admitted image and prepared scope.
It selects the fixed command from the image's admitted vendor, and uses the
single-process policy. It does not provide parent authentication or IPC, and
does not enable product use. The trusted broker must supply a fresh scope that
has not been handed to any other process; the wrapper does not recheck that
its directories remain empty. The broker must serialize all access, stop and
join its pipe forwarding operations before `revoke`, and never duplicate or
retain the borrowed handles. On cancellation or parent disconnect it revokes
before scheduling `drain` on its own worker. The bounded drain result is
`Drained` only when the launcher's single-process attestation, job and process
drain, and profile deletion succeed. Any failure is `Quarantined`; stream EOF
or a vendor response is not drain evidence. The scope directories remain
quarantined even after profile deletion. No caller may derive runtime release
authority from the protocol stream.

The candidate's Antigravity status adapter initializes ACP version 1 and asks
`session/new` with the scoped cwd and no MCP servers; error -32000 is treated
as signed out. Muse initializes MSP experimental capabilities, sends
`initialized`, and calls `account/read`; `loggedOut` with
`credentialRequired: true` is signed out. These describe the existing adapter
and synthetic fixture, not confirmation of the pinned Windows vendors. Their
network, credential-store and child-process requirements remain unqualified.
The caller must supply no user credentials and must not expose a login or turn.
Actual use still requires an independently trusted signed broker, authenticated
host handles and operation grant, vendor fingerprint and Windows qualification.

The internal TypeScript `StatusControlExchange` specifies bounded one-use
control lines and checks the host-supplied peer instance and operation binding.
It is not an authenticator: the native connector must verify the actual held
peer process and channel, validate canonical scope identities and frame UTF-8,
and implement the matching protocol before invoking it. Provider stdio must
never supply a control line. The process-local reservation does not survive
restart; routing must stay closed until the trusted host checks outstanding
scope receipts and handles unknown or quarantined scopes.
The in-memory status reservation keys on separate stable host-authorized
workspace and provider-profile identities, not the per-launch paths in the
control frame. Those stable IDs must come from the trusted host; the in-memory
fence does not authenticate them or persist them across a restart.
The unrouted `StatusRecoveryGate` requires a complete authenticated registry
snapshot, bounds it to 256 unresolved operations, and serially inspects each
exact workspace and launch ID. Active, Quarantined and Unknown all remain held;
malformed records, unavailable inspection or a 20-second deadline close the
gate. A verified empty snapshot can allow a fresh reservation. The native
`InspectStatusRecoveryRecord` calls the existing receipt inspector; the
receipt itself does not authenticate the provider/profile mapping. This gate
does not implement registry storage, single-broker locking, durable new-operation
commit, IPC, or an authenticated adapter. All are required before routing.
`DurableStatusRegistry` is an unrouted transaction coordinator over a future
trusted store capability. It bounds unresolved and used IDs, serializes calls,
requires a committed reservation before returning success, and closes on an
ambiguous commit. It consumes drain evidence only through that store's native
verification capability. The test filesystem store is synthetic: it does not
provide Windows authentication, protected-directory pinning or broker locking.
The real store must hold its cross-process lock for the registry lifetime and
atomically flush the authenticated snapshot before acknowledging a commit.
The unrouted `PreparedScope::readPrivateStatusSnapshot` is a narrower candidate:
it reads only a fixed file inside a live pinned scope while that scope's lease
is held, checking file identity, owner, a protected user/SYSTEM-only DACL and a
1 MiB bound. It returns raw bytes which require complete schema validation. The
existing same-user trust boundary still applies; these checks are not a signed
store or proof of provenance. This per-scope reader is not a shared registry,
provides no write/atomic replacement, and does not provide restart access.
`OpenStatusRegistryAnchor` is a separate unrouted candidate under the admitted
user's fixed LocalAppData location. It pins the NTFS directory chain, checks
owner and protected user/SYSTEM-only ACLs, and retains an exclusive fixed lock
handle. Snapshot reads are bounded and identity checked while the lock is held.
Missing data, lock conflicts, unsupported ACLs or identity failures refuse.
The existing interactive-token admission currently also refuses filtered
administrator tokens. Same-user unrestricted processes remain outside the
boundary; the anchor does not authenticate snapshot provenance or implement
publication through this legacy snapshot reader, schema validation, or production routing. The standalone
anchor fixture is only for a fresh disposable Windows profile and creates a
new synthetic file without deleting or overwriting existing content.
The TypeScript snapshot codec produces deterministic, bounded UTF-8 and rejects
malformed or noncanonical input. It supplies neither authenticity nor rollback
protection. The existing directory pins deny delete sharing; the receipt code
already avoids rename through such pins. A qualified publication protocol must
reconcile that lifetime pin with atomic replacement and crash durability before
the store can acknowledge a write.

The disposable `status-native-rename-fixture.cpp` calls `NtSetInformationFile`
using a fixed same-directory name and a null root. It retains the source and
directory handles with the anchor's share modes and verifies the target file ID
and bytes after the rename. A second case holds the target open and expects
refusal. The fixture resolves the native export only in its own test process.
Windows Server CI exercises ordinary NTFS files. Authenticated snapshot
publication, recovery across interruption and installed admission remain
separate qualification gates for snapshot replacement.

`RegisteredStatusBroker` instead owns an append-only status journal under the
existing NTFS anchor. Separate provisioning creates a versioned journal only
in a new anchor. Normal startup opens the existing lock and journal with
exclusive sharing, verifies ownership and file identity, and rejects missing
or invalid data. No registry replacement or truncation is used. Each bounded
record has a sequence number and SHA-256 integrity check. The journal checks
matching stable provider/workspace/profile identities and a never-reused
launch ID. Stable IDs are host-assigned ASCII identifiers. The journal holds at
most 256 unresolved scopes and 4,096 total transitions, reserving capacity for
each outstanding retirement. It has no online compaction.

The broker flushes a complete reservation before creating a scope or starting
the admitted image. A failed or ambiguous write closes admission for that
owner. Replay accepts complete valid records and refuses malformed or torn
tails. Unresolved records are inspected using the existing native scope
inspector. All observations keep the stable scope held, including when a
crashed owner's job has already exited. A matching retirement is written only
after the bound status operation revoked protocol access, observed its attested
single-process job empty and the held leader signaled, and deleted the profile.
The broker flushes that retirement before exposing `Drained`. Process exit
without a committed retirement supplies no recovery authority.

The journal targets process interruption on local NTFS. Power-loss behavior,
backups restoring older contents, and unrestricted same-user writers are
outside the qualified boundary. The checksum detects damaged records and does
not authenticate a different host. The installed route requires a signed, authenticated bootstrap and an installed
standard-user host. The host binds the grant to the authenticated process,
active attachment, policy revision, stable scope and fresh launch identity.
The native broker is the sole journal writer. The TypeScript connector accepts
retirement only on the authenticated control channel for its exact grant.
It does not open a second journal or attempt a second settlement.

The control and data endpoints use distinct local pipe names tied to the same
fresh nonce. Both use a first-instance account ACL, identification-only SQOS,
and reciprocal verification against the retained host and broker process
handles. The broker requires the control role at open and the matching data
role, nonce and live peer before reserving a scope. The host must open and
verify both endpoints before forwarding any application data.
`StatusHostConnection` opens both with one deadline and pins the admitted
broker. It exposes the duplex data endpoint to the host bridge and consumes
its separate control endpoint in one bounded retirement exchange.

`ServeStatusOperation` launches the admitted fixed status command and owns its
forwarding. The child inherits exactly the launcher-selected stdin, stdout and
stderr ends. Host endpoints, worker events and the parent provider ends are
non-inheritable. Two workers relay raw protocol bytes in opposite directions,
with one 4 KiB buffer each. A third drains stderr into a 4 KiB discard buffer.
The data pipe carries no control or raw diagnostics. An individual EOF ends
its worker without settling the journal. The host requests retirement over
the separate bounded control exchange.

Retirement and disconnect latch forwarding stop, cancel blocked synchronous
provider I/O on the owning threads, and cancel host pipe I/O by its individual
overlapped operation. The wait includes worker exit and kernel completion
before closing the data endpoint. A failed data-end close withholds the
retirement receipt and holds the scope even if the job later drains. Native revoke closes the provider
ends, drains the owned job, and deletes the staged profile. Only a matching
control request and successful durable settlement can produce `Drained`.
The control caller can time out while the worker retains the journal lock
and handles through cleanup. EOF, host loss and uncertain cleanup preserve
the hold.

Hosted Windows tests exercise binary forwarding, diagnostic separation, blocked
writes in both directions, normal control retirement and actual host process
exit. The test child is inert and inherits only explicitly listed handles.
Installed qualification still needs all of the following.

- The authenticated launcher and desktop transport must pin the signed host and
  broker images, deliver held process handles, the matched nonce and the
  one-use status grant, and map the duplex data and framed control channels to
  the exact verified connection.
- Provision `%LOCALAPPDATA%\MuskegHubStatusRegistry` on local NTFS with its
  protected `registry.lock` and `status.journal`. Install each pinned vendor
  image in its protected single-file runtime directory. The normal desktop and
  broker must run under the same interactive standard-user logon on supported
  Windows 11 builds.
- The installed test must exercise actual provider startup in the isolated
  scope, status interoperability, host and attachment loss, process and
  profile cleanup, and durable retirement and restart. Login, model, and
  turn operations require their own grants and containment proof.

### Registry recovery

Keep the broker closed if the journal is missing, torn, corrupt, unexpectedly
older than a trusted receipt, or at capacity. Preserve the directory, lock,
journal and all staged scopes. Record the last known journal sequence and
digest, workspace/profile bindings and all outstanding launch IDs from the
trusted broker and host records. Do not delete, truncate or recreate the
journal to resolve a hold. A readable journal at capacity still has reserved
space to record the proven drain of each outstanding operation.

Any repair or migration requires a separately authorized offline procedure
under exclusive broker ownership. Preserve every used launch ID and every
outstanding scope from both the journal and independently verified records.
A missing process or lease, provider EOF, or an older backup does not release
a scope. If the newest committed frontier cannot be established, retain the
uncertain scopes and leave admission closed. A replacement must be qualified
for authenticated provenance and rollback detection before it can become an
admission source. The implementation never selects a backup or runs an
automatic repair.

`StartBoundStatusOperation` creates the candidate native worker and its control
handler together, checking the grant against the admitted vendor, workspace ID
and launch ID. Workspace and profile paths are derived from the pinned scope;
the fresh scope launch ID is the control operation ID. The separately trusted
host remains responsible for authorizing the grant and attachment. The handler
compares one bounded frame to the exact encoding of a host-owned binding,
revokes and drains even on malformed input, and derives a reply only from the
native operation's terminal state. The caller must authenticate and pin the
peer, stop pipe forwarders, and schedule the call on an owned worker. This handler supplies no
transport, peer authentication, persistent reservation, or production route.

The host-side `createVerifiedWindowsStatusCapability` adapter connects an
authenticated status worker to the existing Windows lifecycle. Its launch
ticket is one-use. It commits the exact durable
reservation before launch, checks the returned binding, stops forwarding, and
reads one bounded, strict UTF-8 retirement frame on a separate control
channel. The registry releases only the expected scope and launch after its
native verifier consumes matching drain evidence. Disconnect or uncertain
retirement leaves the reservation held. This adapter accepts only empty-scope
status. The packaged factory still requires the owner-approved helper and
dependency pins, authenticated inherited channels, a protected durable registry
with cross-process recovery, and native evidence from the exact Windows 11
worker. Login and turns also require a separately qualified credential profile,
workspace staging and revocation that ends access to the staged files.

This describes a test-only helper; it does not enable Windows provider setup or turns.
The helper is a standalone executable built from broker.cpp and linked against userenv
and advapi32. The installed test invokes its absolute packaged path with no arguments.
The helper resolves its own executable path and starts only fixed internal fixture modes.
No external executable, argument, path, environment, or job handle is accepted.

The proposed control stream is bounded ASCII lines over inherited stdin/stdout:

- The broker reports `READY <leader-pid> <descendant-pid>` only after creating the suspended fixture
  atomically in a no-breakaway kill-on-close unnamed job and a no-capability
  AppContainer, verifying its process identity and job membership, and resuming it.
- `CANCEL` terminates the job. `CANCELLED` is emitted only after querying the job
  and observing zero active processes and both retained verified process handles
  signaling, within one 10-second deadline. Unknown, oversized, or malformed input fails
  closed; EOF also closes the job. The control wait expires after 45 seconds.
  Abrupt broker death closes its last job handle. Input and output must be pipes.
  Failure to query or drain the job and failure to delete the profile are reported
  on stderr; profile cleanup failure also changes an otherwise successful exit.

The fixture process tree must not inherit the broker job handle. Standard handles
must be limited by an explicit handle list; the child receives a sanitized environment.
The fixture receives only LOCALAPPDATA, resolved with the Windows known-folder API
for the broker process token, and uses the system directory as its working directory.
This follows the earlier synthetic probe; installed tests must verify it works. Do not
fall back to inheriting the host environment. The broker links shell32, ole32 and uuid
in addition to userenv and advapi32 for known-folder lookup and memory cleanup.
Direct fixture entry requires a no-capability AppContainer and job membership, and
both fixture modes expire after 60 seconds. Entry does not authenticate the synthetic
profile name: the broker independently verifies the expected profile SID and job
before reporting READY. Fixture entry itself provides no production authority.
Package traversal/read permissions must be established by the test installation, not
by modifying the installed tree from the broker. Elevated and service contexts are
not admitted. Profile cleanup after an abrupt broker death requires separate recovery;
the process-tree guarantee does not prove profile or registry cleanup.

The implementation is synthetic only and is not evidence of containment until tested on Windows.
Installed Windows tests must cover denial and failure paths, cancellation, EOF, and
abrupt broker death before this contract can be considered verified.

## Dedicated launch scope candidate

`scope-admission.h` exposes `AdmitPreparedScope` for the trusted launcher.
Link Advapi32, Secur32, Userenv, Shell32, Ole32 and Uuid. The launcher provides
a fresh 128-bit random scope ID encoded as 32 lowercase hex characters. It
supplies the authorized workspace ID from the host, using 1–128 ASCII
letters, digits, underscores or hyphens. It
retains the scope through process drain, then calls `deleteProfileAfterDrain()`
and reports a cleanup failure. The object holds directory handles and owns
the package SID and admitted user SID returned by `packageSid()` and
`userSid()`. It cannot infer process liveness and never deletes an
AppContainer profile from its destructor.

The broker accepts a non-elevated, unrestricted local interactive primary
token in a nonzero Windows session. The authentication session SID must match
the token user. With thread impersonation refused, the current user's known
folder API resolves LocalAppData independently of inherited environment.
The supported path is short, drive-qualified, fixed NTFS. Each ancestor is
opened with reparse traversal disabled at the final component and checked
against the normalized handle path before opening its child. Pins refuse
ordinary write and delete sharing using directory-list handles. Attribute-only updates fall outside the
sharing check. A same-user unrestricted process, administrative volume changes
and kernel access remain outside this boundary.

Admission atomically creates a private reservation in LocalAppData. It refuses
occupied names and creates fresh, empty workspace and provider-profile children
with protected ACLs and a low integrity label. No existing workspace tree or
credential path is staged or granted. Directory hardlinks are unavailable
under the supported NTFS layout and no preexisting files are admitted. The
package SID has root list/traverse/create rights and inherited file
modification rights. Root metadata and ACL modification rights are withheld.
The Windows profile is separately created for the same single-use package SID.
The launcher must request LPAC with zero capability SIDs, verify the child token,
and supply a sanitized environment using only the admitted directories and
explicit system dependencies. Windows process creation uses the admitted
token's actual LocalAppData as the input LOCALAPPDATA for AppContainer
redirection. The fixture separately passes absolute scope paths for the file
checks. The hosted Windows build refused `GetTokenInformation` for
`TokenIsLessPrivilegedAppContainer` with error 87. The fixture exercises
effective access through a disposable file readable to the ordinary account
and All Application Packages. The regular AppContainer can read it, while the
opt-out AppContainer must be denied. The fixture also checks the package SID
and zero capability count on the suspended processes. Scope admission alone
does not qualify network,
browser, registry, IPC, launcher image, or vendor behavior.

The launcher candidate supplies token-derived LocalAppData as the input for
Windows redirection, and the prepared profile as `USERPROFILE`, `TEMP` and
`TMP`. In unsigned profile-control run 52049546455 on candidate 9ff75dd1f,
all effective paths and four file round trips matched the expected fixture
profile scope. This evidence covers that fixture and build, not vendor
behavior or other Windows builds. A rejected `CreateProcess` does not
establish descendant exit or cleanup. Effective paths, access boundaries and
lifecycle still require qualification before production admission. Do not
fall back to inherited environment or invent a location when redirection fails.

On Windows Server 2025, the console fixture with `CREATE_NO_WINDOW` did not
reach its entry marker in single-process run 52050015044. A GUI fixture control
reached entry in run 52050711318. With `DETACHED_PROCESS` for single-process
launches, the console fixture reached its raw pre-CRT entry marker and passed
the hosted checks in run 52051021176 against candidate b1871b613. These runs
retain the LPAC, child policy, job limit and inherited stdio configuration;
they do not establish the underlying cause or qualify vendor behavior. The
fixture does not establish that a real provider loader or workload can operate
under the single-process policy.

`scope-token-policy.h` provides `CheckPackageAccessPolicy` for the held
suspended process and the expected user and package SIDs from trusted
admission. It checks identity and zero capabilities, duplicates the process
token for `AccessCheck`, and measures one read right against three in-memory
DACLs. User plus package must allow. User alone must deny. With both controls
satisfied, user plus All Application Packages denial returns `Match` and
allowance returns `Mismatch`. A contradicted control or failed API call
returns `Unavailable`. Only `Match` qualifies. The fixture checks the
ordinary and opt-out processes before resume, then corroborates the decisions
with a real file. Validate the comparison on each target Windows build before
using it as an admission criterion. This measures effective access on the
tested descriptor and build.

[Microsoft's AccessCheck contract](https://learn.microsoft.com/windows/win32/api/securitybaseapi/nf-securitybaseapi-accesscheck)
specifies the impersonation token and separate operation and access results.

The reservation survives normal termination and abrupt death. Exact unsigned
fixture run 52052254274 exercised crash inspection with the earlier
fixture-only receipt bridge.

Admission now flushes a versioned receipt outside both provider-writable
roots, then writes and flushes a commit file holding the receipt's file ID.
Both files must be present and match before restart inspection.
It binds the authorized workspace and launch ID to the Windows user and
pinned reservation and lease identities. A failed write or publish blocks
launch and leaves the occupied reservation preserved. An uncommitted
receipt carries no authority. After restart, the trusted host supplies the
previously authorized workspace and launch ID. Inspection reads the
committed receipt under the admitted user's LocalAppData and verifies the
record and filesystem identities before checking the lease. A busy lease is
Active. An acquired lease is Quarantined at that instant. Missing, stale or
ambiguous evidence is Unknown. Inspection does not establish process exit or
authorize deletion, ACL changes, or reuse.

Unsigned Windows Server 2025 QA at `0abc65a4d` restarted the synthetic broker
after abrupt termination and checked its persisted receipts using only the
host-assigned launch IDs. It verified that the abandoned leader handle
signaled, and that the abandoned scope, the concurrent live scope, and
unrelated data retained their identities and contents. Missing, uncommitted,
truncated, replaced, wrong-workspace, foreign-scope and stale-lease cases
were refused. The fixture was denied read, write and delete access to the
broker receipt files. [Windows QA run](https://github.com/tunwinlat/muskeg-hub/actions/runs/52212509622)

The local same-user trust boundary still applies. Restart inspection is
by exact host-authorized key. A product caller must authorize that key, retain
its operation identifiers across restart, and enforce allocation and storage
limits before routing. Reclamation and recovery after power loss are outside
the broker-process restart contract. Treat provider-created content as untrusted. A
future staging/export flow must reverify handles, reject linked and reparsed
entries, and enforce file and byte bounds before reading or copying. Do not
mount or copy a live workspace or use any shared profile in this milestone.

Microsoft sources for the supported APIs are
[Launch an AppContainer](https://learn.microsoft.com/windows/win32/secauthz/implementing-an-appcontainer),
[CreateAppContainerProfile](https://learn.microsoft.com/windows/win32/api/userenv/nf-userenv-createappcontainerprofile),
[SHGetKnownFolderPath](https://learn.microsoft.com/windows/win32/api/shlobj_core/nf-shlobj_core-shgetknownfolderpath),
[CreateFileW](https://learn.microsoft.com/windows/win32/api/fileapi/nf-fileapi-createfilew),
and [file access rights](https://learn.microsoft.com/windows/win32/fileio/file-access-rights-constants).
The [file-system algorithm for setting a reparse point](https://learn.microsoft.com/openspecs/windows_protocols/ms-fsa/4aeefef8-92c3-4abc-af7a-a610caf8a165)
requires data-write or attribute-write access. The fixture exercises denial of
both kinds of root handle while allowing creation of files inside the roots.

## Settings installer helper admission

The desktop stays per-user. Electron main derives the current local workspace
attachment and accepts only fixed provider and operation fields. The packaged
connector returns unsupported until the owner-approved helper package and
native bridge are available. Remote clients cannot request the local helper.

The proposed release boundary has three checks.

1. **Installed image identity.** Provision the bridge and per-transaction helper
   together under a protected local NTFS root. Release metadata must bind each
   absolute image to its architecture, digest and allowed signer identity.
   Pin the protected path and executable before validating the held file with
   Authenticode and the approved revocation policy. Retain the pins through
   launch and bind the created process to the admitted image. An elevation
   mechanism must return a verifiable process identity and preserve that file
   binding. A publisher display string, a path supplied by the renderer, and a
   PID received over IPC carry no launch authority.
2. **Reciprocal local IPC authentication.** Use a private, first-instance pipe
   with local-only mode and a narrowly scoped security descriptor. Each side
   must have its expected live process handle from trusted launch or
   rendezvous. Verify the kernel-reported peer process and Windows session
   against that handle before sending or accepting operation data. Bind the
   transaction to the authorized local user and logon. The client opens with
   identification-only SQOS so the server cannot act under the client token.
   Keep the handle for the transaction and retire the channel on disconnect.
   A production rendezvous must securely deliver these expected handles across
   the UAC boundary. Same-session and same-user checks alone cannot supply them.
3. **Operation authorization.** The helper independently validates a
   bounded, single-use, local request issued for the current workspace
   attachment, provider, action and immutable catalog release. It owns
   verification, staging and atomic activation. Status and cancellation can
   affect only the bound operation. Disconnect and restart cannot recreate
   consent. An automatic rollback is confined to the immediate predecessor and
   exact failed activation nonce within that transaction, with the predecessor
   revalidated against the signed catalog admission policy.

`installer-peer.h` implements the reciprocal, same-logon portion of step 2.
It checks pipe direction, kernel PID and session, liveness of the expected
handle, user SID and authentication logon ID. It refuses an impersonating
verifier thread. The unsigned Windows QA fixture passes a single expected
process handle through an explicit inheritance list, tests both directions and
rejects a different live process as either expected endpoint. This fixture
incurs no elevation and the separate Settings fixture exercises the
operation protocol. Neither fixture implements the UAC rendezvous.

The separate, currently unrouted split-token verifier is a candidate for a
same-account UAC rendezvous. It binds both trusted live process handles to the
pipe roles and requires primary, non-AppContainer tokens with matching user and
session, limited host and elevated full helper roles, and reciprocal linked-token
logon observations. Unknown or inaccessible metadata is refused. These checks
are peer identity evidence, not proof of consent, image trust or authorization;
they do not cover another administrator account. The pure policy fixture uses
synthetic facts and does not qualify Windows UAC behavior. The installed factory
remains closed pending trusted bootstrap, signer policy, one-use grants and
real Windows qualification.

`installer-rendezvous.h` adds an unrouted private named-pipe component. A
trusted bootstrap supplies a random, unguessable nonce and both already-admitted
live process handles. The host creates a first-instance local-only pipe with an
explicit account-wide ACL limited to the individual data and metadata rights
needed by the client; it
does not identify a particular process. The host waits with a deadline or abort
event. The client
uses identification-only SQOS; each side verifies its own role before the handle
is returned or accepted. The bootstrap must coordinate both checks before any
application data and supply its own one-use grant. Accept consumes the server
instance exactly once and closes it on failure. Returned handles use blocking
I/O; no grant or handshake is routed. Future integration must first provide
bounded, cancellable I/O. Same-account processes can still cause denial of service by racing the
pipe, but cannot pass the expected-process checks. The component neither launches
nor elevates a process and does not establish signer or consent authority.

`installer-framing.h` supplies an unrouted, single-exchange framing primitive
for a future bootstrap-provided, exclusively owned overlapped pipe. It sends and
receives four-byte big-endian lengths with a 65536-byte maximum. A worker owns
the pipe and outstanding operation storage until completion. Cancellation,
peer exit or deadline releases the caller; a worker whose kernel request does
not drain remains quarantined and counts toward a process-wide limit of 16.
Exhaustion refuses new exchanges. The separate overlapped rendezvous supplies compatible handles; the existing
synchronous variant remains available. A trusted bootstrap must establish that
both peer verifications have finished before calling framing; the framing primitive does not establish peer trust or grant
an operation. The joined same-logon fixture uses a fixture-only peer verifier and inherited
events for the bilateral barrier; it does not qualify split-token or UAC behavior.

The unrouted `WindowsInstallerOperationGrants` candidate is an in-memory,
single-process operation owner, not a consent or activation receipt. Trusted
bootstrap alone resolves the canonical workspace ID, attachment generation,
operation ID, provider, action, catalog revision and expected activation
generation and supplies the opaque peer capability retaining the authenticated
process handle. Before dispatch it revalidates that complete snapshot and peer,
checks cancellation and a monotonic deadline, then consumes the grant before the
trusted synchronous dispatch callback. A repeated operation ID is refused for
the lifetime of the owner, including after cancellation or an uncertain outcome.

Bootstrap must revoke stale attachments, peers and catalog/generation bindings
and signal cancellation on channel loss. A dispatched operation whose result is
lost remains uncertain; it must never be retried based on this memory alone.
The owner retains at most 128 records and fails closed on exhaustion. It does not
survive a restart: durable deduplication, status and reconciliation remain
required before any product routing. It does not accept a path, command, URL,
digest or machine policy, and it does not establish image trust or OS consent.

`GrantInstallerPeer` is an unrouted main-process wrapper for the existing
installer client interface. Trusted bootstrap supplies an authenticated native
channel, canonical host-state resolver and an atomic reservation authority. The
reservation authority must persist unresolved starts across channel replacement
and restart and release them only after trusted durable reconciliation; no such
authority is supplied here. The wrapper sends an internal activation envelope
with the resolved catalog revision and expected activation generation only after
consuming a grant. It forwards ordinary status and cancellation requests, bounds
reply size and wait time, and refuses another start on its channel after a
possible dispatch. The client factory remains closed. Native envelope parsing,
identity binding, protected activation and durable commit/recovery remain
separate and are not validated by this wrapper or synthetic fixtures.

The owner must select the protected signing and update chain for both binaries,
approve signer rotation and revocation, and define whether the supported UAC
flow is same-account administrator consent or also allows another administrator
account. The latter requires an explicit separate model for authenticating the
requesting user's logon. Before release, qualify the real non-elevated desktop,
trusted helper rendezvous, consent and cancellation, protected activation and
rollback, and normal fixture-free packaging on installed Windows 11. Vendor
login and workload compatibility require their own qualification.

[Microsoft's named-pipe APIs](https://learn.microsoft.com/windows/win32/ipc/pipe-functions)
describe endpoint identity. [The WinVerifyTrust file contract](https://learn.microsoft.com/windows/win32/api/wintrust/ns-wintrust-wintrust_file_info)
describes verifying an open file handle.
