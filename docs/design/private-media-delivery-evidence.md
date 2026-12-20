# Private media delivery measurements for #104

Measured at `58fee6e8e206f3c68525f917082c1db613e6b02f` with the built Web UI in Chromium 150 and the built Electron 45.7.0 thin client under Xvfb. Each used a separate profile and an authenticated connection to a standalone Bun server on loopback. The desktop sent RPC through Electron main and the actual sandboxed preload. No providers or real transcripts were used.

## Fixture and bytes

The session held 41 messages, 20 legacy pasted PNGs and one generated 2880 × 1800 PNG. Its `session.jsonl` was **9,656,267 bytes**. Both clients received **2,142,198 bytes** for `sessions:getMessages`, about 22% of the legacy file size. The current server omits the legacy resized attachment field from the UI projection while serving thumbnail data. The 5,417,348-byte generated source produced a 720 × 450 JPEG preview in a **72,420-byte** response, about 1.34% of the source size. These are serialized RPC payload sizes, excluding transport framing. The generated preview arrived over its own RPC. Pasted thumbnails arrived with the transcript.

## Bench results

Each column is one observation in milliseconds. Cold means first server load of the target transcript and first preview encode in that process. The filesystem cache was left alone. Warm means repeat open on the same server with the renderer fetching again after relock or reload. Host load varied. These samples establish which stages occurred and their order of magnitude.

| Stage | Chromium cold (repeat) | Chromium warm | Electron cold | Electron warm |
| --- | ---: | ---: | ---: | ---: |
| Transcript handler, including read/parse/projection on cold | 31.0 | 0.2 | 37.2 | 5.1 |
| Transcript server wire serialization | 5.5 | 6.1 | 9.0 | 8.2 |
| Transcript request to response entering JSON.parse | 234.3 | 175.7 | 90.8 | 97.7 |
| Server send return to transcript JSON.parse entry | 146.5 | 136.4 | 11.5 | 9.8 |
| Transcript client JSON.parse | 3.2 | 2.2 | 2.7 | 6.3 |
| Electron main reply ready to preload resuming | — | — | 16.5 | 136.7 |
| Transcript DOM from transcript request | 507.2 | 363.8 | 297.7 | 497.1 |
| Transcript two-frame proxy from transcript request | 613.4 | 437.7 | 358.6 | 574.5 |
| Generated preview server handler | 358.0 | 15.9 | 332.4 | 56.2 |
| Generated preview server wire serialization | 0.1 | <0.1 | 0.1 | 0.2 |
| Generated preview request to JSON.parse entry | 359.9 | 18.0 | 334.8 | 59.9 |
| Generated preview client JSON.parse | 0.1 | 0.1 | 0.2 | 0.1 |
| Generated preview DOM from transcript request | 997.5 | 475.4 | 714.1 | 664.2 |
| Generated preview DOM to decode promise | 9.7 | 4.0 | 11.4 | 35.9 |
| Generated preview two-frame proxy from transcript request | 1,027.8 | 508.3 | 751.7 | 737.6 |
| First observed viewport image two-frame proxy from transcript request | — (outside viewport) | 508.3 (generated) | 377.5 (pasted) | 596.4 (pasted) |

The Electron cold preview builder spent 294.0 ms inside source read, validation, decode, resize and encode collectively. The warm Electron samples hit the preview cache. The initial Chromium probe captured its cold generated response at 962.6 ms after the transcript request, but the DOM probe expected the caption instead of the generated image's filename in `alt`. It therefore missed that image's cold DOM, decode and frame observations. The corrected observer captured the generated image in the Chromium cold repeat, Chromium warm and both Electron runs. The cold repeat used the existing Chromium build, a fresh profile and a new server process. The preview builder spent 327.4 ms on source read, validation, decode, resize and encode. All images lay outside the viewport at discovery in the Chromium cold repeat. The Electron generated preview was also outside the viewport at discovery. Nine pasted thumbnails mounted in each open, corresponding to the latest transcript window. The viewport figures refer to image bounds at discovery, and browser scroll and layout can change them afterward.

The send-to-parse interval includes transport buffering, delivery and scheduling in the receiving process. It uses each process's aligned epoch clock with no separate synchronization or kernel trace. It measures the JSON parser alone, while the rest of the RPC codec and dispatch are included in the gaps between stages. The Electron bridge interval includes scheduling and serialization/clone overhead between main returning its reply and preload resuming. The two-animation-frame timestamp after decode approximates a presentation opportunity. It does not verify compositor presentation.

The four transcript observations met the 2 s target from the transcript request. The observed viewport images met the 1 s target from that same origin in the three samples with viewport observations. Measuring from PIN entry changes the result. Chromium warm reached the transcript at 1,203 ms and its first viewport image at 1,274 ms. Electron cold and warm reached the transcript at 1,131 and 1,685 ms and the first viewport image at 1,150 and 1,707 ms. In the Chromium cold repeat, server PIN verification took 833.9 ms. The transcript reached its frame proxy 1,615.9 ms after client PIN entry and the offscreen generated image reached its proxy 2,030.3 ms after PIN entry. The original Chromium cold capture had 999 ms of server PIN verification and lacks a client PIN timestamp. Deployment behind a TLS proxy, constrained links, independent repetitions and an actual physical presentation time were outside these measurements.

## Traffic while a session is hidden

These rows distinguish requests issued by the actual UI from the second connection used to drive the fixture. Correlation uses server workspace, client ID, request ID, purpose and target session. The public hidden alias has the same transcript body as the Private benchmark. The probe sets only its returned list entry's `isProcessing` flag to exercise recovery without an agent turn.

| Scenario | Evidence |
| --- | --- |
| Idle with unopened image-heavy session | Startup selected the small public control, fetching its 4,056-byte transcript. In the observed idle period the hidden alias did not receive `getMessages` or a file read; the Private target first got `getMessages` after the user action. The Electron UI did ask the alias for 224 bytes of permission-mode state. |
| Second connection creates a session | Each actual UI added the new row without opening it. The observer made `sessions:getMetadata` after the create, with 832 bytes in Chromium and 823 in Electron. The create RPC belonged to a distinct connection. Neither observer fetched messages for the new row in the corresponding window. |
| Hidden processing watchdog | The Electron client fetched 975 bytes of `sessions:getMetadata` for the unopened alias, with no transcript response in the watchdog window. The app kept the original watchdog timer. The server simulated the processing flag only. |
| Stale reconnect | The transport probe withheld the expired reconnect entry, creating a new connection as an actual expired reconnect would. The Electron client made `sessions:getMessages` for the selected Private session and received `PRIVATE_LOCKED`. The same new connection requested the still-processing hidden public alias and received **2,142,185 bytes**. This is a successful hidden transcript fetch, distinct from both the refused Private refresh and the metadata-only watchdog. |
| Opened control | Unlock followed by automatic selection issued `sessions:getMessages` for the selected Private session, then the 720 px preview RPC. This is the path measured in the timing table. |

The `session_created` path in `App.tsx` routes unknown session IDs through the metadata gate. The branch producer would use that same event path if branching succeeded. After the cold repeat, a distinct connection unlocked the synthetic Private source, fetched its transcript and requested `sessions:create` with the source and final message IDs. The server returned `HANDLER_ERROR` because the parent SDK session was uninitialized. The trace recorded no `session_created` event for the attempt. Ordinary creation is the measured successful path. Observing a successful branch requires initialized provider context. The watchdog chooses metadata for a hidden panel in `useStaleSessionRecovery.ts`. The stale reconnect path in `App.tsx` refreshes the selected ID plus IDs marked processing in the refreshed session list, regardless of whether they have been opened. The Electron trace captured both consequences on one new connection.

## Reproduction

Use Linux with Bun, Chromium, `ss`, `flock`, and Xvfb for Electron. Create a dedicated linked worktree at the measured revision and copy in the probe scripts from the PR. The measured commit predates these scripts. Use owner-only scratch and a machine-local lock shared with other heavy work. Each launch needs a fresh run directory and two distinct unused ports.

```bash
export TMPDIR=/path/to/benchmark-scratch
install -d -m 700 "$TMPDIR"
lock=/path/to/shared/benchmark.lock
fixture="$TMPDIR/fixture"
flock -o "$lock" bun install --frozen-lockfile
flock -o "$lock" bun run webui:build
flock -o "$lock" bun run electron:build
bun scripts/bench/make-long-session.ts --out "$fixture" --sizes 1
bun scripts/bench/make-image-session.ts --out "$fixture" --images 20 --private
bun scripts/bench/prepare-private-media-fixture.ts "$fixture"
bun scripts/bench/instrument-private-media-preload.ts "$fixture"
```

The last command instruments the linked worktree's independent Electron build. Rebuilding Electron restores clean artifacts. The Electron launcher opts into main and preload instrumentation. Supply `ELECTRON_BINARY` if the matching binary lives outside the dependencies. Server instrumentation loads through the explicit Bun preload.

```bash
run="$TMPDIR/web-run"
flock -o "$lock" bash scripts/bench/run-private-media-fixture.sh "$fixture" "$run" web 19114 19214
```

In a second terminal with the same `TMPDIR` and checkout, run the following. Enable Private once per fresh fixture. If onboarding appears, click **Setup later**. Allow the public control to open before selecting **Private**.

```bash
run="$TMPDIR/web-run"
driver=scripts/bench/bench-private-media-client.ts
control=scripts/bench/private-media-control.ts
bun "$control" "$run" enable
bun "$driver" "$run" login setup.ndjson
bun "$driver" "$run" inspect setup.ndjson
bun "$driver" "$run" eval setup.ndjson "[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Private').click()"
bun "$driver" "$run" unlock cold.ndjson
# Run the control after the cold observation so its read cannot warm the transcript.
(umask 077 && bun "$control" "$run" branch > "$run/branch.log")
bun "$driver" "$run" close setup.ndjson
```

For desktop, launch with a fresh run directory using `electron` and prefix the launch with
`BENCH_PROCESSING=261201-bench-hidden BENCH_EXPIRE_RECONNECT=1`. Use that run directory
in the driver commands and skip browser login. Run the control's `create` operation while
the observer remains on an existing session to observe ordinary creation. Allow at least
five 30 s watchdog ticks before using the driver's `reconnect` mode. For a warm sample,
leave Private and relock or reload the renderer, then reopen Private on the same server with
a new NDJSON filename.

The server's `BENCH` records include handler/serialization time and byte count. The Electron main log includes request IDs, parser time and IPC handler timing. The driver's NDJSON records preload completion and mounted DOM/decode/frame proxies. Match transcript and preview responses by request ID across the logs. Cold and warm observations should each have a separate NDJSON file.
