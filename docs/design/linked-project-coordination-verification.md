# Linked-project coordination verification

## Oversized-response cleanup on pinned Bun

On December 28, 2026, five independent loopback trials used Bun 1.3.10 and the coordination transport at `04ad368a18da8e6f3163895c957f40ad40ec03ef` (tree `7d26263db6a48cc317a5c7c457f877c7146e270f`). The client ran with a clean environment. A separate Node HTTPS process on IPv4 loopback used a disposable certificate and flushed 132,096 bytes without ending the response. The transport limits the response to 131,072 bytes.

| Trial | Client rejection | Server-observed socket close after flush | Server fallback used |
| --- | ---: | ---: | --- |
| 1 | 104 ms | 22 ms | No |
| 2 | 55 ms | 19 ms | No |
| 3 | 49 ms | 15 ms | No |
| 4 | 44 ms | 15 ms | No |
| 5 | 56 ms | 22 ms | No |

Every client rejected with `COORDINATION_PROVIDER_FAILED` before its 1,200 ms deadline. The server observed its socket close before the 2,200 ms forced-close fallback in every trial. An outer 12-second watchdog bounded each process.

Run the regression with Bun 1.3.10, Node and OpenSSL available on the test path:

```sh
bun test ./packages/server-core/src/projects/coordination/direct-transport.isolated.ts
```

This receipt qualifies socket cleanup for the clean-environment, oversized-stream loopback case on the pinned runtime. The production Bun transport is gated. Proxy and tracing refusal cases have separate coverage in the transport suite.

## Manual Relay readiness workflow

1. In the same workspace, use the hub orchestration project’s **Settings** → **Linked projects** to link each of the three orchestration peers directly. Both orchestrators must be idle when creating each link.
2. Under **Project coordination** → **Link privacy**, enable **Allow bounded exchanges** in both directions for all three links. If an exact API contract needs sharing, enable **Allow approved API contracts** from its author to each intended recipient.
3. Open **Start a coordination run**, select all three peers, and enter each exact brief. Choose **Minutes** (1–60) and **Maximum reply attempts** (at least 3 for three peers, up to 32). Choose **Review run**, check the recipient, text and limits for each exchange, and select **Approve and start**. Use **Edit** to revise the review before approving.
4. In **Cross-project activity**, find the run and its deadline. With generated replies disabled, expect **Needs review** and zero attempts. Open the matching **Exchange details** by its start time to read briefs and replies. Switch to each peer’s project settings to act on behalf of that peer.
5. In the hub exchange, use **Add integration task** to assign an owner and select existing prerequisites. The hub and the owner can update status once prerequisites permit it. Peer views show the tasks they own and dependency names visible in their own view. For a contract, use **API contracts** → **Save version**, then **Review sharing** and **Approve exact version** for the chosen direct recipients.
6. From each peer’s **Exchange details**, enter one plain-text reply to the hub (up to 4,000 UTF-8 bytes). Select **Review reply**, check the exact text and named hub, then choose **Submit reply** before the deadline. **Edit** returns to the draft. The accepted reply appears under that peer’s brief with its project and submission time.
7. After all three replies are accepted under the current grants, review them in the hub exchange. Select **Complete run**, then **Confirm completion**, or **Cancel** to return to the exchange. The activity badge reads **Replies received** after confirmation. The runtime’s completion check uses the replies. Review task status separately before declaring integration ready.

The reply deadline applies to new submissions. If all replies arrived in time, the hub can confirm completion afterward. After the deadline, **Exchange details** shows a notice under missing replies in incomplete runs that are running, in review, or expired. Use a new reviewed run to collect missing replies. Only the hub can **Stop** a run in progress or in review. Stop preserves accepted replies and closes new submissions and completion. Run controls govern exchange records. Operators carry out and stop external work separately.

Each workspace can retain up to 30 runs. All runs started less than seven days ago count, including those marked **Needs review**, **Replies received**, **Stopped**, or **Expired**. A run still marked **Running** also counts after seven days. When admitting a fresh run, the server can remove records aged at least seven days from their start time if their stored status is other than **Running**. Stopping or completing a recent run does not free a slot early.

A workspace-authorized operator can select any project in that workspace. Run roles and direct-link grants govern available actions in each project view. A peer sees its own exchange, even if it is separately linked to another peer. Exact retries of an accepted reply keep one record while the original authorization is valid. Unlinking, relinking or changing the reviewed grants invalidates the original approval.

### Acceptance cases and evidence

1. **Given** a hub with three approved direct peers, **when** the hub approves three individually addressed briefs, **then** each peer can read its own brief and the hub can read all three. The standalone RPC restart fixture covers this four-project star and zero generated attempts.
2. **Given** an accepted reviewed reply, **when** the same authorized submission is retried after restart, **then** one reply remains, visible to its authoring project and the hub. The restart fixture covers replays and rejects the old submission after unlink/relink or a change to the effective connection.
3. **Given** only two accepted replies, **when** the hub attempts completion, **then** the server refuses it. After the third valid reply, only the hub can complete. The restart fixture covers partial refusal, successful completion and persistence, and a separately stopped run.
4. **Given** a manual run at its deadline, **when** a peer tries a new submission, **then** the server refuses it. If every reply arrived on time, the hub can still confirm. The coordination store regression covers both boundaries.
5. **Given** a keyboard operator in the shared renderer, **when** they open an exchange and review a reply, **then** focus moves to **Edit**, returns to the draft on edit, and returns to the exchange summary after submit. Completion focuses **Cancel** first and returns focus to the summary on cancellation or confirmation. The Chromium fixture asserts these paths at 390 × 844 and 1280 × 900 using mocked RPC.

The standalone restart fixture at `dbab8d61` also covers triangle isolation. Adding a direct link and enabling bounded exchanges in both directions between two selected peers leaves their hub briefs and replies isolated, and the server rejects cross-peer approval tokens.

The shared-renderer fixture uses mocked RPC. Full four-project Desktop and Web end-to-end operation against a real server remains a separate qualification step. Screen-reader checks and stale approval focus recovery also remain open.

## Reproducing manual workflow checks

With Bun 1.3.10, run the standalone server regression from the repository root. It uses disposable configuration and one synthetic hub and three synthetic peers over loopback. The test reopens the same on-disk workspace across server process exits and checks reply and completion retries, changes to links and provider defaults, and recipient visibility.

```sh
bun --no-env-file test ./packages/server/src/__tests__/coordination-restart.isolated.ts
```

The keyboard regression exercises the shared settings renderer at compact and wide viewports. Set `PROJECT_LINKS_CHROMIUM` to a local Chromium executable.

```sh
PROJECT_LINKS_CHROMIUM=/path/to/chromium bun test ./apps/electron/src/renderer/pages/__tests__/project-coordination-keyboard.test.ts
```

## Provider requirements

Production generated replies require an explicitly configured, built-in Pi OpenAI API-key connection with a key saved for that connection, a supported model with an approved exact Responses API identity, and approval of the account and its data-retention terms. The adapter accepts only tool-free structured replies and binds each request to the approved brief, direct link and current credential revision. Queued provider work requires fresh approval after a runtime restart.

The fixture uses `gpt-4.1-mini-2025-04-14`. OpenAI lists its shutdown for January 14, 2027 and recommends GPT-6 Luna. Luna's response identity and the production account need separate qualification. The Responses API request uses `store: false`. Account and organization data controls still need review. [OpenAI deprecations](https://developers.openai.com/api/docs/deprecations) · [OpenAI API data controls](https://developers.openai.com/api/docs/guides/your-data)
