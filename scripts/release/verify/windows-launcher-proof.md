# Windows unsigned crash quarantine fixture

The branch-only Windows Server 2025 workflow builds the unsigned console fixture from the detached startup harness. It pins nine production input hashes before compilation. Only the disposable copied image source and descriptors are overlaid for unsigned fixture admission. The workflow uses the candidate's compile-gated receipt adapter in each native translation unit and uploads source hashes and diagnostic receipts.

The standard-user supervisor starts two detached single-process fixtures. It matches each raw PE entry and READY report to the exact independently held process, checks scoped access and profile round trips, and writes the reservation fields to a test-only file outside LPAC. It abruptly terminates one driver, waits for the held leader to signal, and starts a fresh checker using those same receipt files. The checker requires quarantine of the abandoned reservation and active status of the concurrent reservation. Malformed paths, wrong owner or directory identity, a stale lease, and reuse of the abandoned scope ID must be refused.

Before and after checking, the supervisor compares the abandoned and concurrent AppContainer folders and scoped files by handle-derived identity and verifies their original bytes. It also verifies the unrelated scope sentinel and that the concurrent leader is still running. The disposable runner account is cleaned up after the observations. The checker exercises reservation classification only. The test contains no recovery deletion call or persistent production journal.

Publisher qualification uses a separate trust-only workflow. This run uses only the unsigned fixture and a disposable runner account.
