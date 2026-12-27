# Windows synthetic broker contract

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
