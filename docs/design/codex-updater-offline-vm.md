# Codex updater offline VM: review proposal

Status: design only. This document does not enable the updater, provision a runner, or
replace the compatibility gate. Do not wire it into the production workflow until the
exact implementation and isolated full-gate evidence have been reviewed.

## Objective and boundary

Run the existing pinned Codex compatibility suites inside a disposable Linux guest with
no network interface, no host or guest credentials and no host directory sharing. The
guest test process is an unprivileged user. Its working tree and installed dependencies
come from immutable media; its HOME, configuration and temporary files are disposable.
Loopback must remain available for the existing synthetic server. The exact credential
sandbox suite must run its readable control and all live denial controls; skip, timeout,
missing receipt or inability to enforce isolation fails the gate.

## Proposed inputs and preparation

1. Pin the official Ubuntu 24.04 amd64 cloud image at the immutable release directory
   `https://cloud-images.ubuntu.com/releases/noble/release-20261213/`. Its published
   SHA-256 for `ubuntu-24.04-server-cloudimg-amd64.img` is
   `ce8aacfc51dca2628edf87901336f21d0443bb9961d8523e727f33d76c2c77e2`.
   Verify the signed checksum manifest against a separately trusted Ubuntu cloud-image
   signing key, require this exact digest, and verify the image bytes. A digest copied
   from the same unauthenticated download is insufficient. Pin and review the trust
   anchor and signing-key rotation separately.
2. On a disposable hosted runner, install QEMU and staging utilities from authenticated
   distribution packages. Require supported x86 KVM, a working `/dev/kvm` and an
   explicitly selected `-accel kvm`; fail without fallback. Do not claim TCG is the
   isolation boundary. If device access is unavailable, stop rather than broadening host
   permissions or changing global policy without a separately reviewed runner setup.
3. Before starting the guest, prepare the exact candidate tree and lockfile, Bun 1.3.10,
   and dependencies using the existing frozen-lockfile and `--ignore-scripts` approach.
   The preparation environment needs network access for pinned downloads but must have a
   fresh HOME, scrubbed environment and no persisted Git credentials, provider credentials
   or action tokens. Build from the exact expected commit and record its tree and the
   input archive digests. Reject symlinks escaping the staged tree and exclude `.git`,
   caches, local configuration and credentials. Verify the Codex package against the
   locked integrity and verify the installed runtime again inside the guest.
4. Provide any guest-side packages required for the real tests as authenticated,
   version-pinned offline inputs. The exact package list, package signatures, guest
   initialization format and transitive dependencies remain to be determined. Fail if
   the required package closure cannot be installed without network access.

## Guest execution

- Boot the verified base through a disposable writable overlay. Attach the candidate and
  dependency media read-only, with no virtio-fs, 9p, shared folders, host sockets or
  guest network device. Explicitly disable QEMU's default NIC; leaving network options
  unspecified is not sufficient. Disable monitor, debug and unnecessary device channels.
- Use a fixed, independently reviewed guest supervisor and seed. They must not be
  replaceable by candidate files and must contain no passwords, SSH keys or provider
  credentials. The writable overlay and any test output never become host input files.
- Have the supervisor verify the input digests, mount candidate inputs read-only, start
  the test user with a fresh HOME and TMPDIR, clear supplementary groups and capability
  sets, and set no-new-privileges. Validate real/effective/saved IDs and the read-only
  mount before running tests. The guest may use its own loopback, but no non-loopback
  interface or route may exist. Prove positive loopback and scratch writes, and negative
  external routing and source writes.
- Execute the same suites and required positive/negative controls as the existing
  compatibility script, including the exact pinned `codex-cli` version check. Preserve
  existing coverage and fail the credential suite on any skip. The existing unrelated
  Windows-only skip in the session-client suite must be accounted for explicitly; no
  Linux live-control skip is acceptable.
- The guest supervisor, not the candidate, owns the result channel. Candidate output is
  captured separately with strict size and time bounds, never interpreted as a control
  message. Only after observing the actual test exit statuses and required controls may
  the supervisor emit a bounded, sanitized receipt. Protect the serial device, supervisor
  files and any receipt authentication material from the test user. The host accepts one
  well-formed, complete receipt bound to the staged input digests and rejects duplicate,
  absent, malformed, oversized, late or ambiguous output. The host must not mount or
  parse a guest-writable disk as a trusted receipt.

## Qualification before wiring

First review the exact QEMU device list, trusted host launcher, package closure, guest
bootstrap, UID/capability checks, and the receipt protocol with Security and Reliability.
Use benign fixed-command tests to prove host and guest identity, missing KVM refusal,
no NIC, read-only inputs, scratch writes, bounded output, timeout, malformed receipt and
failed/skipped-test refusals. Then run the original full pinned gate once in a
credential-free isolated hosted job. Verify the exact commit and inputs, and compare the
coverage and nested readable/denial outcomes with the original gate. Do not activate
discovery, publication, releases or production changes during qualification.

This architecture is not yet qualified. In particular, actual hosted nested KVM
availability, cloud-init bootstrap without network, authenticated offline package
closure, exact inner Codex sandbox behavior, receipt non-forgeability and runtime bounds
are open. GitHub describes nested virtualization on hosted runners as experimental, so
runner compatibility must be established and failure must remain closed.

## QA-only implementation under review

The `scripts/codex-updater/qa-vm-*` helpers are an isolated draft, not production wiring.
The image has been changed to the independently researched Ubuntu Minimal Jammy amd64
release `20261216`, SHA-256
`c6a20ae560937359db570f9cd8e2be69671c3344eba122796ef769e78fbadd58`.
The image verifier requires the Ubuntu cloud-image signing fingerprint
`D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81` and the exact image digest. The package
verifier checks Bubblewrap `0.6.1-1ubuntu0.3` against the Ubuntu archive keyring,
signed Jammy updates metadata, index digest and package digest. The guest image's
published manifest lists the declared Bubblewrap dependencies `libc6`, `libcap2` and
`libselinux1`. This QA-only comparison retains that verified input but does not install
it. It instead checks the pinned bundled Bubblewrap's digest, ownership, mode and
`--argv0` and `--ro-bind-fd` support as the guest test user, and fails if a system helper is on the suite
PATH. The suite and its controls remain unchanged. Guest test dependencies are not yet
proven.

The QA orchestrator expects a separate clean checkout at the exact candidate commit. It
pins Bun 1.3.10's official Linux x64 baseline archive SHA-256 to
`41201a8c5ee74a9dcbb1ce25a1104f1f929838b57a845aa78d98379b0ce7cde2` and
verifies it before extracting or executing Bun. It checks KVM device/group metadata before downloading, prepares package
and image inputs, stages tracked source with frozen dependency installation and scripts
disabled, and creates read-only payload media. Before validation it removes only regular
`.npmrc` files in dependency subtrees, reports their count, and rechecks all tracked files;
other credential-like paths and unsafe symlinks still fail closed. Staging diagnostics are
limited to allowlisted phases and bounded installer failure categories; raw installer and
size-monitor output is never emitted. While installation is running, a partial size summary
is accepted only for vanished-entry errors and is still checked against the cap. The final
size scan is strict; if installation ends during a partial sample, that sample is followed
by one strict rescan. The final launcher requires the original
UID/GID, exactly the scoped KVM supplementary group, zero capabilities, no-new-privs and
a fresh host network namespace. It generates its own private seed and nonce, selects q35
and KVM only, disables the default NIC and host sharing, and bounds serial output. The
host reports only fixed categories for VM timeout, process failure, and a missing receipt.
The host also records nonce-bound supervisor and suite progress names with monotonic
elapsed seconds; these are diagnostic only and never replace the terminal receipt.
The guest root supervisor runs the existing `--offline` test branch as an unprivileged user;
the VM replaces the old outer host Bubblewrap wrapper, which is **not** exercised by
this direct guest QA. Reviewers must assess equivalence of the new VM boundary before
any production wiring.

Before the guest denial checks, the supervisor restricts the fixed present console,
kernel-log and raw disk nodes to root, rejects links and wrong device types, and runs
identity verification and the access-denial checks in the same dropped child. Denial checks
include disk partitions and aliases, seed mounts, cloud-init copies and supervisor file
descriptors. Only fixed boundary and access categories enter failure receipts.

The branch-only workflow checks for at least 12 GiB free after installing runner tools.
Downloaded inputs have individual size caps; the temporary staging tree has a 6 GiB
monitored budget and 4 GiB per-file cap; payload ISO size is capped at 4 GiB. The stage
directory is removed before boot. The disposable guest overlay has a 4 GiB virtual-size
cap; serial is capped at 1 MiB and the guest test log at 2 MiB. Staging usage is sampled
while Bun runs, not enforced by a filesystem quota, so short-lived overshoot between
samples remains possible. The pinned source image's reported virtual size is
2,361,393,152 bytes, below the overlay cap. The actual frozen dependency tree and peak
CI disk usage have not yet been measured by this harness.

The root-only supervisor parses the captured credential fixture output for exactly the
11 pinned case names, including all eight Linux live cases, no fixture skips and a clean
summary. Only that fixed count is included in the versioned completion receipt. Bun
output remains an untrusted textual input to the parser: Security must assess whether
the reviewed exact source and locked package inputs are sufficient for the intended
test-integrity claim; the parser alone cannot authenticate a hostile process's text.
On a reported credential-fixture skip, a bounded classifier may add a fixed reason
category to the failure receipt; unknown or ambiguous messages remain unknown. It
never emits the fixture text and does not change the no-skip gate.

Only local unit/syntax checks and image-manifest verification have been performed. No
guest boot, end-to-end media build, KVM-host launch, original-wrapper equivalence or
candidate suite result is established. In particular, the seed's confidentiality,
guest device ordering and mount behavior, bounded completion channel, offline package
closure and live credential controls all still require independent review and positive
and negative hosted qualification. This implementation must not be used as a release or
updater gate merely because the helpers exist.
