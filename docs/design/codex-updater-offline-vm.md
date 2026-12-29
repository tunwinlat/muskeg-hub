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
