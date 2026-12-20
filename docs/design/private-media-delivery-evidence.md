# Private media delivery measurements for #104

Measured at `58fee6e8e206f3c68525f917082c1db613e6b02f` with the built Web UI in Chromium 150 and the built Electron 45.7.0 thin client under Xvfb. Each used a separate profile and an authenticated connection to a standalone Bun server on loopback. The desktop sent RPC through Electron main and the actual sandboxed preload. No providers or real transcripts were used.

## Fixture and bytes

The session held 41 messages, 20 legacy pasted PNGs and one generated 2880 × 1800 PNG. Its `session.jsonl` was **9,656,267 bytes**. Both clients received **2,142,198 bytes** for `sessions:getMessages`, about 22% of the legacy file size. The current server omits the legacy resized attachment field from the UI projection while serving thumbnail data. The 5,417,348-byte generated source produced a 720 × 450 JPEG preview in a **72,420-byte** response, about 1.34% of the source size. These are serialized RPC payload sizes, excluding transport framing. The generated preview arrived over its own RPC. Pasted thumbnails arrived with the transcript.

## Bench results

Each column is one observation in milliseconds. Cold means first server load of the target transcript and first preview encode in that process. The filesystem cache was left alone. Warm means repeat open on the same server with the renderer fetching again after relock or reload. Host load varied. These samples establish which stages occurred and their order of magnitude.

| Stage | Chromium cold | Chromium warm | Electron cold | Electron warm |
| --- | ---: | ---: | ---: | ---: |
| Transcript handler, including read/parse/projection on cold | 38.5 | 0.2 | 37.2 | 5.1 |
| Transcript server wire serialization | 7.9 | 6.1 | 9.0 | 8.2 |
| Transcript request to response entering JSON.parse | 266.9 | 175.7 | 90.8 | 97.7 |
| Server send return to transcript JSON.parse entry | 157.8 | 136.4 | 11.5 | 9.8 |
| Transcript client JSON.parse | 2.7 | 2.2 | 2.7 | 6.3 |
| Electron main reply ready to preload resuming | — | — | 16.5 | 136.7 |
| Transcript DOM from transcript request | 487.7 | 363.8 | 297.7 | 497.1 |
| Transcript two-frame proxy from transcript request | 552.9 | 437.7 | 358.6 | 574.5 |
| Generated preview server handler | 396.4 | 15.9 | 332.4 | 56.2 |
| Generated preview server wire serialization | 0.1 | <0.1 | 0.1 | 0.2 |
| Generated preview request to JSON.parse entry | 398.0 | 18.0 | 334.8 | 59.9 |
| Generated preview client JSON.parse | 0.1 | 0.1 | 0.2 | 0.1 |
| Generated preview DOM from transcript request | — | 475.4 | 714.1 | 664.2 |
| Generated preview DOM to decode promise | — | 4.0 | 11.4 | 35.9 |
| Generated preview two-frame proxy from transcript request | — | 508.3 | 751.7 | 737.6 |
| First observed viewport image two-frame proxy from transcript request | — | 508.3 (generated) | 377.5 (pasted) | 596.4 (pasted) |

The Electron cold preview builder spent 294.0 ms inside source read, validation, decode, resize and encode collectively. The warm Electron samples hit the preview cache. The initial Chromium probe captured its cold generated response at 962.6 ms after the transcript request, but the DOM probe expected the caption instead of the generated image's filename in `alt`. It therefore missed that image's cold DOM, decode and frame observations. The corrected observer captured the generated image in the Chromium warm run and both Electron runs. The Electron generated preview lay outside the viewport at discovery. Nine pasted thumbnails mounted in each open, corresponding to the latest transcript window. The viewport figures refer to image bounds at discovery, and browser scroll and layout can change them afterward.

The send-to-parse interval includes transport buffering, delivery and scheduling in the receiving process. It uses each process's aligned epoch clock with no separate synchronization or kernel trace. It measures the JSON parser alone, while the rest of the RPC codec and dispatch are included in the gaps between stages. The Electron bridge interval includes scheduling and serialization/clone overhead between main returning its reply and preload resuming. The two-animation-frame timestamp after decode approximates a presentation opportunity. It does not verify compositor presentation.

The four transcript observations met the 2 s target from the transcript request. The observed viewport images met the 1 s target from that same origin in the three complete image samples. Measuring from PIN entry changes the result. Chromium warm reached the transcript at 1,203 ms and its first viewport image at 1,274 ms. Electron cold and warm reached the transcript at 1,131 and 1,685 ms and the first viewport image at 1,150 and 1,707 ms. PIN verification in the observed Chromium cold open took 999 ms at the server, but that run lacks the client PIN timestamp. Deployment behind a TLS proxy, constrained links, independent repetitions and an actual physical presentation time were outside these measurements.

## Traffic while a session is hidden

These rows distinguish requests issued by the actual UI from the second connection used to drive the fixture. Correlation uses server workspace, client ID, request ID, purpose and target session. The public hidden alias has the same transcript body as the Private benchmark. The probe sets only its returned list entry's `isProcessing` flag to exercise recovery without an agent turn.

| Scenario | Evidence |
| --- | --- |
| Idle with unopened image-heavy session | Startup selected the small public control, fetching its 4,056-byte transcript. In the observed idle period the hidden alias did not receive `getMessages` or a file read; the Private target first got `getMessages` after the user action. The Electron UI did ask the alias for 224 bytes of permission-mode state. |
| Second connection creates a session | Each actual UI added the new row without opening it. The observer made `sessions:getMetadata` after the create, with 832 bytes in Chromium and 823 in Electron. The create RPC belonged to a distinct connection. Neither observer fetched messages for the new row in the corresponding window. |
| Hidden processing watchdog | The Electron client fetched 975 bytes of `sessions:getMetadata` for the unopened alias, with no transcript response in the watchdog window. The app kept the original watchdog timer. The server simulated the processing flag only. |
| Stale reconnect | The transport probe withheld the expired reconnect entry, creating a new connection as an actual expired reconnect would. The Electron client made `sessions:getMessages` for the selected Private session and received `PRIVATE_LOCKED`. The same new connection requested the still-processing hidden public alias and received **2,142,185 bytes**. This is a successful hidden transcript fetch, distinct from both the refused Private refresh and the metadata-only watchdog. |
| Opened control | Unlock followed by automatic selection issued `sessions:getMessages` for the selected Private session, then the 720 px preview RPC. This is the path measured in the timing table. |

The `session_created` path in `App.tsx` routes unknown session IDs through the metadata gate. The branch producer would use that same event path if branching succeeded. The retained measurements are for ordinary creation. The synthetic transcript has no live provider branch context. The existing `probe-background-fetch.ts` documents the same fixture limitation. The watchdog chooses metadata for a hidden panel in `useStaleSessionRecovery.ts`. The stale reconnect path in `App.tsx` refreshes the selected ID plus IDs marked processing in the refreshed session list, regardless of whether they have been opened. The Electron trace captured both consequences on one new connection.

## Reproduction

Use a new isolated worktree at the measured revision and a dedicated scratch directory. Keep one fixture launch active at a time under the same machine-local lock as builds. The scripts preserve run logs and require fresh run directories. They use a fixed synthetic PIN and token. Use the real profile only for normal app usage.

```bash
export TMPDIR=/path/to/benchmark-scratch
lock="$TMPDIR/bench.lock"
fixture="$TMPDIR/fixture"
flock -o "$lock" bun install --frozen-lockfile
flock -o "$lock" bun run webui:build
flock -o "$lock" bun run electron:build
flock -o "$lock" bun scripts/bench/make-long-session.ts --out "$fixture" --sizes 1
flock -o "$lock" bun scripts/bench/make-image-session.ts --out "$fixture" --images 20 --private
bun scripts/bench/prepare-private-media-fixture.ts "$fixture"
bun scripts/bench/instrument-private-media-preload.ts
```

The last command annotates the isolated Electron build output only. Rerun the Electron build to remove the annotations. The source server instrumentation loads via an explicit benchmark-only Bun preload. For the desktop run, supply `ELECTRON_BINARY` if the matching installed binary is elsewhere. For the built Web UI use `web` below and omit the processing and expired-reconnect switches when only measuring latency.

```bash
BENCH_PROCESSING=261201-bench-hidden BENCH_EXPIRE_RECONNECT=1 \
  flock -o "$lock" bash scripts/bench/run-private-media-fixture.sh \
  "$fixture" "$TMPDIR/electron-run" electron 19105 19205
```

From another terminal at the same checkout, run `bun scripts/bench/private-media-control.ts 19105 enable` once per fresh fixture. In the Web UI call the driver's `login` mode first, which obtains the loopback cookie through normal authentication. If onboarding appears, click **Setup later**. The driver can inspect the DOM and select controls through CDP. Let the normal public control open, then select **Private** and run the measured unlock. Repeat after navigating out of Private and selecting it again, or after a Web UI reload, to capture the warm server case.

```bash
driver=scripts/bench/bench-private-media-client.ts
cdp=http://127.0.0.1:19205
run="$TMPDIR/electron-run"
bun scripts/bench/private-media-control.ts 19105 create
bun "$driver" "$cdp" eval "$run/setup.ndjson" \
  "[...document.querySelectorAll('button')].find(e=>e.textContent.trim()==='Private').click()"
bun "$driver" "$cdp" unlock "$run/cold.ndjson"
# After the watchdog has had at least five 30 s ticks, force a stale reconnect.
bun "$driver" "$cdp" reconnect "$run/reconnect.ndjson"
```

The server's `BENCH` records include handler/serialization time and byte count. The Electron main log includes request IDs, parser time and IPC handler timing. The driver's NDJSON records preload completion and mounted DOM/decode/frame proxies. Match transcript and preview responses by request ID across the logs. Cold and warm observations should each have a separate NDJSON file.
