# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

- **Linked projects** — Connect projects in the same workspace so their orchestrators can coordinate work across repositories. Link or unlink from either project while both orchestrators are idle. Switching providers keeps the links intact.
- **Project coordination** — Review separate briefs for several direct peers in one run. Peers can review and submit manual replies, and the hub can complete the run after reviewing them. Project settings show exchange activity, integration task ownership and dependencies, and approved API contract versions.

- **Refresh Pi models** — In AI settings on desktop or in the Web UI, open a Pi connection’s menu and choose **Refresh Models**. For direct Anthropic and OpenAI API-key connections, refreshing keeps your saved tier selections and default model. — [#248](https://github.com/tunwinlat/muskeg-hub/pull/248) — `1b1de7518`

- **Antigravity and Muse Code preview** — Connect an installed CLI from desktop or Web UI on a trusted Linux workspace host with Bubblewrap. Choose a model and use Execute mode in a standard chat. Private sessions are unavailable.

## Improvements

- **Link permissions** — Review and remove saved link scheme permissions in desktop App settings. Permissions are scoped to each server; older saved choices will ask again. — [#175](https://github.com/tunwinlat/muskeg-hub/issues/175)

- **Bundled Codex** — Updated the bundled Codex CLI to 0.180.0.

- **Queued prompt delivery** — Queued prompts run in order after the active turn finishes. Pressing Stop returns pending prompts to the composer and keeps them out of the queue after a restart. — `f70cf6ff3`

- **Automatic Pi model discovery** — Direct Anthropic and OpenAI API-key connections refresh model availability automatically. Pi can use new Anthropic models when Anthropic reports the capabilities Pi needs. OpenAI discovery shows account models that the bundled SDK supports. If discovery fails, Pi can use cached or bundled choices. — [#250](https://github.com/tunwinlat/muskeg-hub/pull/250) — `2f8572f41`

- **Pi SDK update** — Updated the bundled Pi SDK from 1.9.0 to 1.11.0. — [#249](https://github.com/tunwinlat/muskeg-hub/pull/249) — `aa08f8a71`

## Bug Fixes

- **Live chat progress** — Chat now shows current activity, finished tool counts and elapsed time in place of rotating loading text. When a turn has no confirmed activity, the status line shows that it is waiting.

- **Chat sync** — Opening a running chat preserves its history alongside live updates. The Web UI also checks for missed prompts and replies when a tab resumes or a visible chat stays busy.

## Breaking Changes

- **Native Codex on macOS** — Macs can manage the local Codex account and list models. Local Codex sessions cannot run while Private session isolation is being verified. — [#258](https://github.com/tunwinlat/muskeg-hub/pull/258)
- **Native Codex on Windows** — ChatGPT Codex sessions are unavailable in workspaces hosted on Windows. Existing chats remain readable, and Windows clients can use Codex in workspaces on supported remote hosts. — [#95](https://github.com/tunwinlat/muskeg-hub/issues/95) — `f571cac22`
