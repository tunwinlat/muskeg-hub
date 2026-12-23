# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

- Choose **Refresh Models** in AI settings to update a Pi connection’s model choices on desktop or in the Web UI. Your saved tiers and default model stay in place.

## Improvements

- Direct Anthropic and OpenAI API key connections now refresh model availability automatically. Pi can use new Anthropic models when the provider supplies compatible capabilities. OpenAI choices are limited to models supported by the bundled SDK. If discovery fails, Pi can use cached or bundled choices.
- Updated the bundled Pi SDK from 1.9.0 to 1.11.0.

## Bug Fixes

## Breaking Changes
