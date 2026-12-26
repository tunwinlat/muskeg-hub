# macOS release acceptance inventory

Run each architecture on a matching native Mac in a disposable signed-out GUI account. Record the
OS version, architecture, artifact digest, command, outcome and logs. A green installed smoke is
only the explicitly named checks below; it is not full release acceptance. Never use real provider accounts.

| Criterion | Minimum reliable environment and evidence | Status |
| --- | --- | --- |
| DMG copy and launch; packaged Native Codex signed-out account read; local workspace, session, project, team and settings persist across restart | Native arm64 and Intel runners: `bash scripts/release/verify/mac-installed-smoke.sh <dmg> <arm64\|x64> <new-evidence-dir> <free-port>`; assertions go through the renderer RPC bridge | Harness provided; native execution required |
| Bundled Pi runtime streaming | The same command runs the shipped Pi subprocess and shipped Bun directly against a synthetic loopback endpoint | Harness provided; native execution required; this does not exercise the app session bridge |
| Local file access and refusal | The same command reads an isolated synthetic file through renderer RPC, refuses a protected path and symlink, and verifies recovery | Harness provided; native execution required |
| Remote workspace, wrong-token refusal and outage recovery | Native runner: `node scripts/release/verify/mac-remote-smoke.mjs <installed-app> <dependency-installed-product-root> <new-private-scratch> <result-json>`; real server, synthetic certificate and credentials; upload only result JSON | Harness provided; native execution required |
| App chat streaming and persistence | The installed smoke sends a synthetic session through renderer RPC to a loopback Pi endpoint, asserts partial and final events and verifies the transcript after restart | Harness provided; native execution required; does not operate the visible composer or prove UI rendering |
| Codex sandbox refusal | Installed app, synthetic file outside allowed scope; assert denial and no side effect | Fixture and native execution required |
| Keychain and file permissions, shell, children and deep links | Disposable macOS account, isolated temporary keychain, native OS delivery and explicit refusal checks; verify cleanup | Native execution required |
| Native binaries and minimum OS | Inspect every shipped Mach-O slice and LC_BUILD_VERSION, including nested dependencies, on both artifacts; run on oldest supported OS | Inventory and matching OS execution required; Electron floor alone is insufficient |
| Signed update and architecture selection | Private isolated update feed with signed predecessor and candidate for each architecture; seed data, update in place, verify signature and data, reject wrong-architecture candidate | Signing setup and native rehearsal required; no publication |
| Distribution | Verify Developer ID signature, notarization and stapled ticket on final DMGs and ZIP payloads; manual Gatekeeper launch | Protected signing and macOS execution required |
| Existing platforms | Run existing Windows and Linux release checks without modifying their evidence or inputs | Integration CI required |

The script copies the app from the mounted DMG to an isolated installation directory, but uses a
real macOS user session and may interact with that account's Keychain or Launch Services. Use a
fresh disposable account and runner, never a personal account. A free CDP port must be reserved for
the duration; run only on a trusted isolated runner. The script does not establish signing trust,
notarization, full sandbox coverage, or an update. Retain logs only after checking them for secrets.

The standalone remote harness uses a fresh private scratch directory and a separate product checkout
with locked dependencies installed. Its generated token, TLS private keys and app profile stay in
scratch; only the sanitized result JSON is intended for upload. It binds the server to loopback and
uses a per-process trust anchor, without changing macOS trust settings. Its simulated input exercises
the real form and IPC but does not establish native keyboard or clipboard behavior.

## Manual packaged-app chat check

The automated fixture uses the renderer API and checks streamed events and persisted messages. To
cover visible composer behavior and recovery after a provider outage, perform this separately on
both native architectures:

1. In a disposable signed-out Mac account, install the candidate DMG into an isolated directory and
   start it with an isolated config and Electron profile. Record the artifact digest and OS version.
2. Start an OpenAI-compatible test server bound only to `127.0.0.1`. Its chat-completions endpoint
   must send a deterministic streaming response in at least two chunks and record the request count;
   it must not forward requests or use real credentials. Use a synthetic key and a test model.
3. In the app, configure a Pi custom OpenAI-compatible connection to that loopback endpoint and make
   it the session's connection. Send a unique prompt from the actual composer. Confirm the service
   received it, the response appears incrementally and the final text matches the fixture exactly.
4. Quit and reopen the app using the same isolated profile; confirm the user and assistant messages
   persist. Stop the fixture, send another prompt and confirm an error appears rather than a false
   success. Restart the fixture and confirm a subsequent turn succeeds.

Record screenshots or sanitized event logs, fixture version, artifact digest, architecture and each
outcome. Avoid collecting the synthetic credential or unrelated profile contents. This procedure is
not satisfied by the direct Pi subprocess probe and does not cover Codex sandboxing.
