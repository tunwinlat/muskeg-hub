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
| Codex sandbox refusal | Installed app, synthetic protected file and controlled turn; assert denial, positive control and no side effect | Fixture and native execution required |
| Finder shell and deep links | Disposable Mac account, Finder launch and native `open` delivery | Native execution required |
| Credential storage and OS permissions | Synthetic credential in an isolated config; manual TCC deny/allow and any provider Keychain checks in a disposable account | Native execution required |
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

## Remaining native checks

Use a fresh disposable GUI account and a separate synthetic profile on each native architecture.
Never reset permissions, alter a Keychain, or use a real account on a personal Mac. Record the exact
app digest, OS version, architecture, steps, expected and actual outcomes, and sanitized evidence.
The commands below are preparation or observation, not evidence that the app behavior passed.

- **Finder shell:** In the disposable account create a synthetic executable outside the default
  launchd PATH with `mkdir -p "$HOME/qa-bin"`, then
  `printf '#!/bin/sh\nprintf "QA_SHELL_OK\\n"\n' > "$HOME/qa-bin/qa-shell-probe"` and
  `chmod 700 "$HOME/qa-bin/qa-shell-probe"`. Add only that directory to the disposable user's login-shell PATH.
  Quit the app and double-click the installed DMG copy in Finder. Through a controlled synthetic
  agent turn, run `command -v qa-shell-probe` and `qa-shell-probe`; require the expected path and
  marker. Record the shell, exit status and sanitized output. Also exercise a failing login shell
  in a separate disposable account and verify startup continues with the documented fallback.
  A terminal-launched app alone does not establish Finder environment behavior.
- **Native deep links:** With only the disposable candidate registered, open
  `open 'muskeghub://settings/shortcuts'` from Terminal and confirm the installed app opens the
  shortcuts settings. Repeat with the app already running and after quitting it. Record actual
  navigation and whether a new window appeared. Test an untrusted action link with synthetic
  input and `send=true`; confirm it does not send a turn or silently elevate permissions. A parser
  unit test or CDP-only navigation does not prove Launch Services delivery. Use no OAuth callback
  codes or real links. Run only on a disposable user because URL registration is user state.
- **Credential store and Keychain:** With an isolated `CRAFT_CONFIG_DIR`, save a synthetic API key
  through app setup, restart, and verify the connection still uses it against a loopback fixture.
  Check `od -An -tx1 -N8 "$CRAFT_CONFIG_DIR/credentials.enc"` yields the `MUSKEG1` header and
  `stat -f '%Lp' "$CRAFT_CONFIG_DIR/credentials.enc"` reports restrictive permissions; do not
  print file contents or the key. Hub's credential manager uses encrypted file storage, not an OS
  Keychain backend; successful file-store testing is not evidence of Keychain use. Test any
  vendor-specific Keychain interaction separately in a disposable account with synthetic items and
  no vendor login; report unavailable if the provider requires a real account. Do not change the
  default Keychain or export its contents.
- **TCC and child processes:** On an interactive disposable Mac, explicitly deny then allow only
  the requested Accessibility, Screen Recording or Automation permission when exercising the
  corresponding Muskie feature against a synthetic document/browser page. Confirm denial is
  surfaced without a hang or unintended action, then confirm the allowed action and that the child
  process exits after the operation. Record the OS prompt, app response and process outcome without
  screenshots of private content. Do not use `tccutil reset` on an existing user's account. Hosted
  runners can run noninteractive subprocess checks, but cannot establish these consent flows without
  an available GUI session and controlled interaction.
- **Installed Codex controls:** The existing signed-out account-status check proves runtime
  availability only. A separate deterministic loopback model fixture must drive the **bundled**
  Codex through a real app session; use synthetic files in the isolated profile, never credentials.
  In Explore, attempt to read a synthetic protected config file directly and through a symlink,
  and write outside the allowed plans/data/temp roots. Require refusals and unchanged files; read a
  permitted synthetic file as a positive control. Check Ask/Guarded approvals and Execute behavior
  separately according to their policies. Record the applied profile, command outcomes and artifact
  identity; if no suitable macOS fixture exists, mark this blocked. Linux bubblewrap results do not
  establish macOS sandbox behavior.

## Signed predecessor-to-candidate rehearsal

Mac auto-update is currently disabled. The installed smoke uses a clean environment without an
update kill switch, checks the platform refusal through renderer IPC before and after an explicit
check on both launches, and inspects the updater log. The isolated updater suite covers scheduler
refusal; the native smoke does not wait six hours for a periodic tick. This is not an update test.
For a future explicitly authorized updater candidate, use separate signed predecessor and
candidate builds per architecture, the same Developer ID team and a private isolated feed; never
publish them as a public release. Verify both DMG/ZIP pairs with
`MACOS_SIGNING_TEAM_ID=<team-id> MACOS_EXPECTED_VERSION=<trusted-release-version> bash apps/electron/scripts/macos-distribution.sh verify <arm64|x64> <artifact-dir>`.
Record signatures, notarization, versions, SHA-256 and feed manifest hashes. On matching native
Macs, seed a disposable predecessor with `node scripts/release/verify/cdp.mjs <port> seed <seed.json> <test-home>`,
perform the actual in-app update, then run `node scripts/release/verify/cdp.mjs <port> assert-seed <seed.json>`
against the relaunched candidate. Confirm version, persisted data and downloaded architecture.
Test missing and swapped architecture metadata separately: release validation must reject missing
assets, and runtime refusal may be claimed only if the candidate implements and demonstrates it.
Hosted Macs can run a controlled rehearsal after protected signing and private feed setup; owner
signing credentials, approvals and manual Gatekeeper checks are separate prerequisites. Do not
enable the updater or record the rehearsal as passed before those steps are complete.
