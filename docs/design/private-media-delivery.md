# Private image and attachment delivery

[Issue #104](https://github.com/tunwinlat/muskeg-hub/issues/104) investigates opening and viewing
image-heavy sessions in the Web UI and desktop thin client. The [benchmark and fetch audit](private-media-delivery-evidence.md)
cover the current client paths. This proposal leaves the transport and on-disk representation as
they are while the next measurements determine which changes are warranted.

## Current design and constraints

- Each client uses authenticated WebSocket RPC for history and local media. The Web UI receives
  the response in the browser. The Electron thin client receives it in main and sends the result
  through the desktop bridge. Base64 uses four ASCII bytes for every three input bytes, before
  JSON framing. A large frame can delay unrelated RPC traffic on that connection.
- [#172](https://github.com/tunwinlat/muskeg-hub/pull/172) made hidden watchdog refresh and
  session creation metadata-only. After a stale reconnect, the renderer still asks for full
  messages for the selected session and sessions marked as processing. Bounded turn mounting
  limits the initial DOM, while the whole transcript still crosses the socket.
- [#193](https://github.com/tunwinlat/muskeg-hub/pull/193) removed stored `resizedBase64` from
  the history sent to clients, retained inline thumbnails, and introduced viewport-driven
  renditions. The inline path typically requests 720 px and reserves the image's aspect ratio.
  The lightbox generally requests the original on demand. Session-info thumbnails use the
  separate, session-relative 16–256 px preview RPC from
  [#220](https://github.com/tunwinlat/muskeg-hub/pull/220).
- Preserve the authenticated connection and workspace checks, per-connection Private unlock,
  expiry and relock behavior, stale-response discard, and legacy attachment display. Keep the
  verified-file, byte, pixel, traversal and format limits from
  [#228](https://github.com/tunwinlat/muskeg-hub/pull/228) and
  [#229](https://github.com/tunwinlat/muskeg-hub/pull/229) across any transport or cache change.
  Preview failures covered by those limits must keep their refusal semantics.

## Transport, renditions and caching

| Option | Browser | Electron thin client | Adoption criterion |
| --- | --- | --- | --- |
| Bounded RPC renditions and paged history | One authenticated connection covers authorization and data. Small frames reduce interference. | Same request contract for local and remote servers. Main still parses and bridges JSON results. | Start here. Use the end-to-end stage breakdown to choose the byte budget and page size. |
| Binary media responses | Could remove base64 and JSON parsing for media. Binary frames on the existing socket still contend with history and events. | Main-process and IPC copy costs need measurement. Requires compatible negotiation and version fallback. | Assess only where encoding or bridge copies remain significant after bounding payloads. |
| Authenticated HTTP | Moves media off the RPC connection and allows a streamed response. A header-based request displayed through a blob URL still needs buffering before display in the straightforward implementation. Private responses forgo the browser cache. | Main could fetch for the requesting window and deliver through scoped IPC. A custom protocol adds a second boundary and needs an isolated requester identity. Remote connections must retain existing TLS, pinning and proxy behavior. | Reconsider only if remote original-image loads or RPC contention miss the measured target after bounded history and previews. |

Keep viewport-triggered fetch and asynchronous decode. Measure which images the initial viewport
actually asks for, then test scroll-back, rapid switching and relock. Preserve dimensions without
reading full pixels on the renderer, and keep fixed size tiers, a bounded cache and a concurrency
cap. Existing PNG/JPEG renditions are the reference. Compare encoding time, bytes, visual quality
on fine text and decode cost before trying WebP. Treat AVIF separately because the current bounded
preview decoder refuses formats whose coded pixel bounds it cannot establish.

Memory-only renditions avoid storing extra copies. A persistent cache is an optional follow-up if
cold rendition generation is repeatedly material. Use a byte and age budget, atomic writes,
variant and source identity validation, and explicit invalidation for replace, delete and privacy
changes. A session-local directory is a storage location, not an access boundary. Keep Private
renditions memory-only until the persistence proposal accounts for direct local access, backup,
export, branch, deletion, crash residues and public-to-Private transitions. Cache hits always
pass the same authorization and verified-file checks as misses.

## Conditional HTTP access model

The existing Web UI cookie authenticates the browser login. Private access lives on the current
RPC connection and workspace. A cookie is shared across tabs. An opaque grant naming the
issuing connection is a bearer credential. In the earlier issue sketch, presenting that grant
with a cookie would still allow a second tab in the same signed-in profile to use a copied grant.
Header placement avoids accidental URL exposure and does not prove the caller is the issuing
connection. The desktop has a similar requirement. A global protocol callback that accepts a
renderer-supplied window handle cannot rely on that handle as requester identity.

Keep HTTP for Private files deferred until an implementation can demonstrate the required isolation.
If the transport is revisited, document who can observe and use each credential and what the
server trusts. A Private web design would need an explicit per-request binding to the unlocked
connection in addition to Web UI authentication. One design to evaluate would authorize each
request through the live WebSocket and require proof of possession scoped to that request, with
a per-client, memory-only browser key. A live WebSocket check alone still authenticates
the grant issuer. Any prototype must demonstrate that a locked peer sharing the login cannot
use copied grant material, replay a captured proof or invoke the issuing client to sign its
request. Evaluate key access, same-origin script access, replay, browser lifecycle and cost
before accepting that design. Same-origin checks, Fetch Metadata and narrow
CSP are defense in depth, and the existing-origin compromise remains a separate trust assumption.
If isolation cannot be demonstrated, keep Private delivery on the connection-scoped RPC.
[Fetch Metadata](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Fetch_metadata).

Desktop should derive identity from the calling window and frame in main, plus that window's
current authenticated RPC binding. Reuse the renderer transport sender validation for the
app-owned top-level frame and supported shell URL. Recheck the same host, frame and workspace
binding before returning an asynchronous result. Main owns any transport credentials. Prefer
a narrow IPC request over a globally registered protocol. Consider a protocol only with enforceable window
isolation and a separate review against #176, including packaged renderer origins and agent
HTML preview iframes.
[Electron IPC sender validation](https://www.electronjs.org/docs/latest/tutorial/security#17-validate-the-sender-of-all-ipc-messages),
[Electron protocol partitions](https://www.electronjs.org/docs/latest/api/protocol#using-protocol-with-a-custom-partition-or-session).

For either platform, any HTTP prototype must satisfy these conditions before it is eligible to ship.

- Check the current client, workspace and session permission before path lookup, stat or cache
  access. Reuse the session-scoped verified-file boundary and read from the checked handle.
  Tie cache entries and in-flight work to the authorized workspace, session, verified source
  identity and rendition. A cache key never grants access. Restrict the input to a session ID,
  a canonical relative path and an allowlisted rendition. Reject hidden and persistence files,
  invalid paths, redirects out of the session tree, and hardlinked media. Return the same denial
  for existing and missing media when Private is locked.
- Check authorization again before releasing any bytes, including on a cache hit and after an
  asynchronous read, decode or close. Bind asynchronous work to the authorization generation
  so a request started before lock fails even if the client unlocks again before it completes.
  Check the generation at response commit and before each streamed write. Cancel pending and
  streaming work on lock, expiry, connection disposal and workspace or privacy changes.
  Revocation stops further delivery. Clear pending loads, mounted images, object URLs and
  client caches when it occurs.
- Require bounded absolute grant lifetime and bounded outstanding work. No issue or renewal
  touches the sliding unlock. Use non-sliding checks for grant validation and stream
  revalidation. Revalidate against the current unlock and the absolute lifetime
  from [#170](https://github.com/tunwinlat/muskeg-hub/pull/170). Follow the server's
  connection lifecycle during reconnect. Lock, expiry, PIN changes or a new connection invalidate
  previous authorization. Refresh only in response to demand.
- Use no-store across the Private route, including errors, and omit validators. Keep Private
  responses out of service-worker, disk and proxy caches. Avoid a cacheable public response for
  content that can later become Private unless revocation has a separately validated policy.
  Keep credentials out of URLs, logs and telemetry. Redact filenames and session identifiers at
  proxy and application logging boundaries. Serve only verified raster types with strict MIME
  handling and no content sniffing. Keep active documents and SVG out of this route.
  [HTTP Caching, §5.2.2.5](https://www.rfc-editor.org/rfc/rfc9111.html#section-5.2.2.5).
- Require positive and negative tests in two browser tabs and two Electron windows. Cover a
  locked peer, another workspace, relock during I/O and response, lock/re-unlock, expiry, PIN
  change, stale and replayed reconnects, a warm cache, public-to-Private changes, clipboard or
  URL credential exposure, and caps on reads, requests and cached bytes. Include HTTPS through
  a reverse proxy and direct loopback use. Obtain an independent review of the implementation.

## Independent security review of #239

Proceed with bounded, connection-scoped RPC and remeasurement. Keep the earlier #104 HTTP and
Electron protocol sketches deferred. This was a source and evidence review at `d252e8fe9`.
The loopback samples establish timing and request paths. The stale reconnect captured
`PRIVATE_LOCKED` on a new connection for the selected session. The transport isolation and
revocation cases below still require implementation tests. Applicable ASVS control areas are
session management, access control, file handling, data protection and security logging.

| Priority and component | Evidence and impact | Condition and owner | Retest |
| --- | --- | --- | --- |
| High · Web requester binding | A cookie and copied bearer grant can travel together from a locked peer in the same browser profile. A live unlock lookup for the issuer still permits that reuse. | Web and server owners must demonstrate independent request binding and replay rejection before any Private HTTP route ships. | Pending two-tab test with copied grant and proof. |
| High · Electron requester binding | `renderer-transport/sender-validation.ts` and `manager.ts` derive the host from the actual sender. #220 removed local image schemes and tightened iframe CSP after #176. A shared protocol handler with a supplied window ID would lose that boundary. | Desktop owner should preserve the same per-window transport and iframe restrictions, with main-owned credentials and stale sender rejection. | Pending two-window, subframe, navigation and stale-host tests for any new route. |
| High · In-flight revocation | `sessions:readFilePreview` rechecks current access after rendering and closing the verified file. The renderer loaders discard old epochs. `PrivateUnlockStore` tracks deadlines, so a live-state check alone cannot detect lock followed by re-unlock during a pending read. | Server and client owners should carry an authorization generation through I/O, cache hits and final delivery, including a session's transition to Private. Never let a completion or cache fill advance the unlock. | Pending controlled lock/re-unlock during read, decode, close and delivery, and expiry during streaming. |
| High · File and cache scope | #220 provides the session-relative boundary. #228 and #229 bound formats, decoding and byte reads. A path-based cache or generic file endpoint would lose the narrower session authority. | Server owner should preserve verified-handle reads, size and format refusals, and locked existing/missing parity. Apply `no-store` from first delivery for any session media that can become Private. A later relock cannot retract browser, proxy or disk copies already cached. Keep persistent renditions deferred until transition and crash recovery are validated. | Pending warm-cache tests across clients and workspaces, replacement, and public-to-Private tests with browser, service worker and proxy caching. |
| Medium · Logging and benchmark isolation | Production `file-read-log.ts` records bounded metadata and a per-process path ID. The benchmark traces raw targets and can inspect renderer DOM, so the trace is sensitive if misdirected. The marker and loopback address leave fixture and CDP target identity unverified. | Benchmark owner should enforce canonical scratch containment and validate the generated workspace, require distinct free ports and verify launched server/profile identity before probing, and gate bundle instrumentation to the isolated build. Use protected run outputs, suppress token printing, and keep raw trace fields out of production logs. Product owners should test redaction at the app, proxy and error-reporting boundaries. | Shell and CommonJS syntax checks passed. Guard behavior and log redaction require targeted tests. |

Benchmark reproduction also needs the probe scripts from #239 alongside the measured source
revision. The measured revision predates these scripts.

## Attachment storage and migration

Continue to read legacy inline thumbnails. Measure their share of the current frame separately
from the on-disk legacy `resizedBase64` field. Paging can reduce the amount fetched without
rewriting files, so move thumbnails to file references only if they are still a material share
of the initial page or retained history. Use the existing attachment files and a guarded
session-relative lookup. Avoid making every historical thumbnail an eager RPC.

Ship a reader that accepts both inline and referenced forms before introducing a writer.
On normal persistence, remove an inline thumbnail only when a valid replacement exists and
all applicable readers can consume it. Keep a fallback for missing files. Verify older builds
and rollback, frontend display, resend and provider input, branch, export/import, and viewer
handling. Test legacy data without thumbnail files and installations with interrupted writes.
Perform no bulk rewrite. Require Private checks on any secondary file reads.

## Incremental PR plan

1. **Bound reconnect and history payloads.** Reuse [the chat-memory plan](chat-memory.md). Keep
   hidden processing chats on metadata unless a concrete visible consumer needs content. Add a
   byte-bounded, turn-aligned initial page for selected/open panels with compatible old client
   and server fallbacks. Aim for at most 2 MiB per initial or stale-reconnect page on the
   image-heavy fixture. A message or turn larger than the budget needs an explicit fallback
   with access checks. Test scrolling, jumping, searching, streaming merges and both normal and
   stale reconnect. Confirm zero history/media reads for unopened sessions in idle, watchdog
   and creation cases, and no hidden transcript read during stale reconnect. Record frame counts
   and bytes for the first page and each refreshed panel.
2. **Re-measure before changing the image pipeline.** Use the same Private fixture on the local
   Web UI and Electron thin client. Target p95 under 2 s from selection (after unlock) to
   displayed transcript, and under 1 s from selection to all initially visible images. Use
   at least 20 opens per client and cache condition to grade the p95. Report server-cold
   and warm separately, including whether the renderer cache is warm. Report unlock,
   original lightbox and scroll-back separately from the initial open. No automatic full
   image reads for bounded-preview refusals. Repeat via an authorized representative HTTPS
   link or controlled proxy with documented RTT and bandwidth before assessing new transport.
   Tune cache and preview budgets only if the corresponding stages are material.
3. **Consider attachment references and persistent previews independently.** Use the
   compatibility matrix and invalidation checks above. Require measured wire or cold-read gain
   on the same fixture. Keep both optional and reversible.
4. **Reopen transport design only with evidence.** Compare bounded RPC, binary and HTTP at
   the measured link conditions. Set explicit budgets for lightbox and concurrent metadata
   latency from that baseline. Require platform compatibility and the Private review gates above.

Track an explicit stale-reconnect lock indicator separately if needed. The absolute unlock
lifetime has already shipped. This investigation introduces no transport, migration or
deployment change.
