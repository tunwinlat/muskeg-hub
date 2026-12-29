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

## Manual three-project workflow

1. In the same workspace, open the initiating orchestration project and use **Settings** to link it to each peer while both orchestrators for each link are idle.
2. In **Project coordination** → **Link privacy**, allow bounded exchanges in both directions for each peer. Enable approved API contracts in any direction where an exact version may be shared.
3. In **Start a coordination run**, select the named peers, enter each approved brief and choose the limits. Select **Review run**, then **Approve and start**.
4. Open **Cross-project activity** and **Exchange details**. With generated replies disabled, the run enters **Needs review**. Each peer can see its own approved brief and assigned work. The initiating project can see the whole run and use **Stop**.
5. Assign integration tasks and dependencies in **Exchange details**. The owning project marks its task complete after reviewing the brief and carrying out the work. In **API contracts**, save an exact version, review sharing, and approve the named direct recipients.
6. From each peer's **Exchange details**, write one plain-text reply before the run deadline. Review the exact text and hub recipient, then submit. The hub and replying peer can read that reply with its project attribution and submission time.
7. After all named peers reply, the hub reviews the results and confirms **Complete run**. Task status is tracked separately.

Operators carry out the handoff and implementation. The run stores each reply and its request identity together so retrying the same reviewed submission does not create another reply. Unlinking, relinking, changing the reviewed grants, or replacing the authorized orchestrator requires a fresh run. A stopped run preserves accepted replies and closes further submissions.

A workspace-authorized operator can select any project within that workspace. Run roles and direct-link grants govern the reply and completion actions available from each project view.

## Reproducing manual workflow checks

With Bun 1.3.10, run the standalone server regression from the repository root. It uses disposable configuration and three synthetic projects over loopback. The test reopens the same on-disk workspace across server process exits and checks reply and completion retries, changes to links and provider defaults, and recipient visibility.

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
