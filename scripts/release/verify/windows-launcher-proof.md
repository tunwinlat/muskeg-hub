# Windows unsigned launcher fixture

The branch-only Windows unsigned launcher fixture workflow compiles the repository fixture on a disposable Windows x64 runner. A copied image-admission source omits publisher verification for this test build. Its fixture descriptor pins the exact SHA-256 and length. Production launcher, scope, image identity, PE, hash and job checks remain in use. The workflow uploads only source hashes and diagnostic receipts.

The run requires admitted fixture bytes, refusal of a same-size altered image, refusal of write and replacement while pinned, and successful rename when released. For each cancel, EOF and abrupt driver termination case, the unsigned fixture checks workspace/profile I/O and denial of the protected sibling and other profile. The driver holds independently verified leader and descendant process handles until both signal. Resumed profiles remain quarantined.

Use the separate official-vendor trust-only job for publisher evidence. The fixture workflow does not exercise an installed app or vendor provider.
