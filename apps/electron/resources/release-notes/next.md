# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

- **Linked projects** — Connect projects in the same workspace so their orchestrators can coordinate work across repositories. Link or unlink from either project while both orchestrators are idle. Switching providers keeps the links intact.
- **Project coordination** — Review separate briefs for several direct peers in one run. Peers can review and submit manual replies, and the hub can complete the run after reviewing them. Project settings show exchange activity, integration task ownership and dependencies, and approved API contract versions.

## Improvements

- **Queued prompt delivery** — Queued prompts run in order after the active turn finishes. Pressing Stop returns pending prompts to the composer and keeps them out of the queue after a restart. — `f70cf6ff3`

## Bug Fixes

- **Live chat progress** — Chat now shows current activity, finished tool counts and elapsed time in place of rotating loading text. When a turn has no confirmed activity, the status line shows that it is waiting.

- **Chat sync** — Opening a running chat preserves its history alongside live updates. The Web UI also checks for missed prompts and replies when a tab resumes or a visible chat stays busy.

## Breaking Changes
