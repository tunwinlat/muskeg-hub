# Releasing Muskeg Hub

This is the release contract: what a Muskeg Hub release consists of, how it is built, and the
rules the GitHub release workflow (`.github/workflows/release.yml`, section 6) follows so that installed apps can update themselves.
The in-app updater (electron-updater with the GitHub provider) reads only what this document
describes, so a release that doesn't follow it either fails to update users or updates them to
the wrong thing.

Desktop distribution for v1.0.5 and v1.0.6

| Platform | Installer | In-app updates |
|---|---|---|
| Windows x64 | NSIS, per user (`Muskeg-Hub-x64.exe`) | Yes |
| Linux x64 | AppImage (`Muskeg-Hub-x86_64.AppImage`) | Yes, when run as an AppImage |

macOS distribution is deferred for v1.0.5 and v1.0.6. For a later release with published signed and notarized
Apple Silicon and Intel DMGs, install each macOS version manually while signed in-app upgrades
are being qualified.

Releases live at <https://github.com/tunwinlat/muskeg-hub/releases>.

## 1. Versions and tags

- Version format: `X.Y.Z` (semver, no prerelease suffix for now). The first release is `1.0.1`.
  Muskeg Hub versions are independent of upstream versions.
- Tag format: `vX.Y.Z` (for example `v1.0.1`), on the commit that is released. electron-updater
  expects the `v` prefix (electron-builder's GitHub default, `vPrefixedTagName`).
- The tag must equal the package version (`release:check` enforces it), and the release's
  prerelease flag must match the tag: no semver suffix → not a prerelease. Suffix tags are rejected
  for now (section 7).
- A version is released once. Never move a tag or reuse a version number: installed apps compare
  versions only, so a rebuilt `1.0.1` would never reach anyone who already has `1.0.1`. With
  immutable releases on (section 11), GitHub enforces this.

### Where the version lives

Bump all of these together, in one commit, before tagging:

- `"version"` in every workspace `package.json` that follows the app version: the root
  `package.json` and every `apps/*/package.json` and `packages/*/package.json`, **except**
  `packages/session-mcp-server` (versioned independently). For 1.0.1 that is 14 files.
  `apps/electron/package.json` is what the app reports at runtime (`app.getVersion()`), and
  `packages/shared/package.json` is what the shared `getAppVersion()` reads.
- `bun.lock`: run `bun install` after editing the package.json files (it rewrites the 13
  workspace `version` lines), then check `bun install --frozen-lockfile` passes.
- Docs that quote the current version: `README.md` ("The current version is …") and the
  placeholder in `.github/ISSUE_TEMPLATE/bug_report.yml`.

`bun run release:check vX.Y.Z` verifies the package.json part (see section 3).

## 2. Release notes

Single source of truth: `apps/electron/resources/release-notes/X.Y.Z.md`.

- That file is bundled into the app (What's New) **and** is the GitHub Release body. electron-updater
  reads the release body from GitHub as the update's `releaseNotes`, so the in-app notes and the
  release page always say the same thing.
- `apps/electron/resources/release-notes/next.md` is the pending-notes accumulator: feature PRs add
  bullets there. It is never shown in the app and never used as a release body.
- Rolling notes into a release, in the version-bump commit:
  1. Create `X.Y.Z.md` from the bullets in `next.md`. Keep the section headings that have bullets
     (`## Features`, `## Improvements`, `## Bug Fixes`, `## Breaking Changes`), drop empty ones.
  2. Reset `next.md` to its empty template (the intro paragraph plus the four empty headings).
- The release workflow fails if `X.Y.Z.md` is missing or has only headings.

## 3. Release helper: `bun run release:check`

`scripts/release/check-release.ts` (tests: `scripts/release/__tests__/`, run in CI by
`.github/workflows/validate.yml`).

```bash
# Gate: tag format, package versions, notes. stdout = the release body.
bun run --silent release:check v1.0.1 > release-notes.md

# After a build: also check the packaged feed and the update manifest against the installer.
bun run --silent release:check v1.0.1 \
  --app-update-yml apps/electron/release/linux-unpacked/resources/app-update.yml \
  --manifest apps/electron/release/latest-linux.yml

# After uploading: re-download the assets into a directory and verify them there.
bun run --silent release:check v1.0.1 --manifest dl/latest.yml --manifest dl/latest-linux.yml
```

| Check | Fails when |
|---|---|
| tag (always) | not `vX.Y.Z` (prerelease suffixes included) |
| versions (with a tag) | any app-versioned package.json differs from the tag |
| notes (with a tag) | `apps/electron/resources/release-notes/X.Y.Z.md` is missing or only has headings |
| `--app-update-yml <path>` (repeatable; no tag needed) | the packaged feed has anything other than exactly `provider: github`, `owner: tunwinlat`, `repo: muskeg-hub`, `updaterCacheDirName: muskeg-hub-updater`. A `token`-like key, a `publisherName` (builds are unsigned), `private`, a custom `host` or any other key fails. |
| `--publisher-name <CN>` (repeatable) | only for signed builds later: then `publisherName` must be present and equal exactly these names |
| `--manifest <latest*.yml>` (repeatable; needs a tag) | the manifest's `version` isn't `X.Y.Z`; it doesn't name exactly one file; `path` ≠ `files[0].url`; or that installer (next to the manifest, or in `--assets-dir <dir>`) doesn't match the manifest's `sha512` and `size` |

Exit codes: **0** all checks pass (stdout is the notes file, verbatim, when a tag was given);
**1** a check failed (every problem listed on stderr, stdout empty); **2** usage error.
Diagnostics go to stderr only, so redirecting stdout is safe.

## 4. Building

Every build passes `--publish never`. electron-builder must never talk to GitHub: on CI with a tag
it would otherwise try to publish by itself. (If anything did run it with publishing enabled,
electron-builder's GitHub default is to create a draft, which installed apps never see.) The
`publish` block in `electron-builder.yml` still matters: it is how electron-builder writes the
update feed into the app (`resources/app-update.yml`) and generates `latest*.yml`. Keep it to
`provider`/`owner`/`repo`: every key in it is copied into `app-update.yml`.

| Platform | Runner | Command (from the repo root) |
|---|---|---|
| Windows x64 | `windows-latest` | `pwsh -NoProfile -ExecutionPolicy Bypass -File apps/electron/scripts/build-win.ps1` (Windows PowerShell 5.1 `powershell` works too; CI uses `pwsh`) |
| Linux x64 | `ubuntu-latest` (or any x64 Linux with `bun`, `node`, `npx`, `curl`, `unzip`) | `bash apps/electron/scripts/build-linux.sh x64` |

Both scripts install dependencies (`bun install --frozen-lockfile`), download the pinned Bun
runtime (checksum-verified), stage the Claude Agent SDK binary and ripgrep, build the app with
`bun run electron:build` (main process with the Pi agent server, interceptor, WhatsApp worker and
Codex MCP bridge; preload; renderer; resources), stage the Pi agent server bundle into
`resources/pi-agent-server`, package it with electron-builder, check the bundle for a baked-in
Sentry DSN, verify the update metadata, and finish by printing the packaged `app-update.yml` and
the list of files to upload. They fail if any expected file is missing, or if `latest*.yml`
doesn't reference the installer by name.

**Bun runtime: one copy.** Every platform packages Bun once, in `resources/app/vendor/bun/`
(`bun.exe` on Windows), through the top-level `files` in `electron-builder.yml`. 1.0.1 shipped a
second `bun.exe` on Windows in `resources/vendor/bun/` (108 MiB extra installed, about 15 MB in the
installer) from a Windows-only `extraResources` entry. Keep `!vendor/bun/**/*` in `win.files`:
electron-builder turns a platform `files` list that only excludes into a second matcher starting
from `**/*`, and without the exclusion both matchers copy `bun.exe` to the same file at once (EBUSY
on Windows). The release workflow's "Check bundled components" step fails if
`resources/vendor/bun` exists. The backend runtime resolver checks `resources/app/vendor/bun`
first and only falls back to `resources/vendor/bun`, so a stale 1.0.1 copy is never preferred.

**`uv` is not bundled.** The document tools (`markitdown`, `pdf-tool`, `docx-tool`, `xlsx-tool`,
`pptx-tool`, `img-tool`, `doc-diff`, `ical-tool`) run Python scripts with `uv run --python 3.12`.
The app uses a bundled `resources/bin/<platform>-<arch>/uv` if one exists; releases ship none, so
it runs the `uv` on the user's `PATH` (see the README's prerequisites). On first use `uv` downloads
Python 3.12 and the scripts' packages, so the document tools need network access either way.
Bundling `uv` would add a pinned, checksum-verified binary per platform (about 15 to 18 MB
compressed, about 50 MB installed, MIT/Apache-2.0 licence text to ship) and a version to keep
current. That is an owner decision for a later release. If it is bundled, extend the "Check
bundled components" step to require it.

**NSIS first-install fix: electron-builder 26.12.0 or later.** Stock electron-builder before
26.12.0 over-reads the per-user Programs path in `setInstallModePerUser` (`multiUser.nsh`) and
crashes about 1 in 3 first installs on some Windows versions (`System.dll`, `0xC0000005`, offset
`0x1581`; electron-builder #10296). 1.0.1 carried a bun patch with the fix (electron-builder PR
#9769); 1.0.2 uses an electron-builder release that includes it, and the patch is gone. The release
workflow step "NSIS template has the first-install fix" fails the build if the installed
`app-builder-lib` template lacks the fixed line or still has the over-read, so a downgrade can't
bring the crash back. Update installs were never affected: that branch only runs when no
`InstallLocation` is registered yet.

### Build environment: everything baked in is public

The main-process bundle **inlines some environment variables as string literals**, so their values
ship inside every installer and anyone can extract them:

| Build path | Inlined variables |
|---|---|
| `scripts/electron-build-main.ts` (used by `build-linux.sh` and `build-win.ps1` via `bun run electron:build`) | `SLACK_OAUTH_CLIENT_ID`, `SLACK_OAUTH_CLIENT_SECRET`, `MICROSOFT_OAUTH_CLIENT_ID`, `MICROSOFT_OAUTH_CLIENT_SECRET`, `SENTRY_ELECTRON_INGEST_URL`, `CRAFT_DEV_RUNTIME` (empty string when unset) |
| `apps/electron` `build:main` script (not used by the release builds) | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `SLACK_*`, `MICROSOFT_OAUTH_CLIENT_ID` |

Both, and `build-linux.sh` itself, also load a repo-root `.env` if present. Rules for the release environment:

- Set only values that are **safe to publish**: OAuth *client IDs* and "secrets" of public/desktop
  OAuth clients that the provider treats as non-confidential (e.g. PKCE desktop apps). Never a
  confidential client secret, API key, token or password. If in doubt, leave it unset: users can
  configure their own OAuth apps.
- No `.env` file in the release checkout.
- `SENTRY_ELECTRON_INGEST_URL` and `CRAFT_DEV_RUNTIME` unset (the build fails on a Sentry DSN unless
  `MUSKEG_ALLOW_SENTRY=1`).
- No `GH_TOKEN`/`GITHUB_TOKEN` in the build steps' environment (not needed).
- No `CSC_LINK`/`WIN_CSC_LINK`/`CSC_KEY_PASSWORD`/Azure signing variables in 1.0.x: signing changes
  the update contract (section 8).

### Build-environment guard: `bun run release:check-env`

`scripts/release/check-build-env.ts` (tests: `scripts/release/__tests__/check-build-env.test.ts`)
enforces these rules. The release workflow runs it twice per platform:

```bash
# Before the build, in the build job's environment: no forbidden variable set, no token, no .env.
bun run --silent release:check-env --forbid-github-token
# After packaging: scan the packaged app for secrets.
bun run --silent release:check-env --scan apps/electron/release/linux-unpacked/resources   # win-unpacked on Windows
```

| Check | Fails when |
|---|---|
| Environment (always) | any of these is non-empty: `*_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_CLIENT_ID`, `SLACK_OAUTH_CLIENT_ID`, `SENTRY_ELECTRON_INGEST_URL`, `CRAFT_DEV_RUNTIME`, `MUSKEG_ALLOW_SENTRY`/`CRAFT_ALLOW_SENTRY`, Sentry upload settings, signing variables (`CSC_*`, `WIN_CSC_*`, Azure, `APPLE_*`); full list with reasons in `FORBIDDEN_BUILD_ENV`. `MICROSOFT_OAUTH_CLIENT_ID` (public PKCE client) is allowed. |
| `--forbid-github-token` | `GH_TOKEN` or `GITHUB_TOKEN` is set |
| dotenv files (always) | the repo-root `.env`, `.env.local` or `.env.production*` exists, or any `.env*` in `apps/electron` or `apps/electron/src/renderer` (Vite root); `.env.example` is allowed |
| `MICROSOFT_OAUTH_CLIENT_ID` (always) | it is set but not a GUID (it is inlined verbatim) |
| `--scan <path>` (repeatable) | a packaged file contains a secret pattern (Google OAuth client secret, Microsoft Entra client secret, Slack tokens, GitHub tokens `gh[pousr]_…` and `github_pat_…`, Sentry DSN or ingest host) or the literal value of any forbidden variable that is set |

Exit codes: **0** clean, **1** problems found (each listed on stderr; values are never printed, only the
variable or file, pattern and offset), **2** usage error.

- **Not scanned:** the vendored binaries (the Claude Agent SDK native binary, ripgrep, Bun). They
  come from checksummed downloads or npm, not from the build environment, and are reported as
  skipped.
- **Allowlist (`ALLOWED_PUBLIC_VALUES`):** known-public third-party values that a pattern flags.
  Each entry is keyed by the file's path suffix, the pattern and the sha256 of the exact matched
  value (the value itself is never stored), and is printed as "allowed". The same value in any
  other file, or any other value in that file, still fails. The entries cover the public Google
  desktop-app OAuth client of `@earendil-works/pi-coding-agent` (RFC 8252 §8.5) and the public
  Codex feedback Sentry DSN and its ingest hostname in the packaged Windows x64 `codex.exe`.
  The scanner still checks the rest of the Codex executable. When updating its npm pin, verify
  any new findings against the lockfile-verified vendor executable and tagged upstream source.
  Hash the exact matched bytes locally and keep raw values out of the repo, logs and PRs.
- **Blind spots:**
  - A Slack *client secret* is 32 plain hex characters, indistinguishable from any hash, so it has
    no scan pattern. Only the environment check catches it, or the literal-value scan if the
    variable is set where the scan runs.
  - The literal-value scan misses values that were escaped, split, minified or encoded on the way
    into the bundle, and values shorter than 8 bytes.
  - A secret that only existed in a `.env` and matches no pattern is caught only by the `.env`
    check.

### Build inputs in the release workflow

The only build input is the optional repository **variable** (not secret) `MICROSOFT_OAUTH_CLIENT_ID`,
a public PKCE client ID; it is empty until one exists. The single token any build job sees is its
read-only `GITHUB_TOKEN`, in the dependency-install step only: `@vscode/ripgrep`'s postinstall
downloads `rg` through the GitHub API and hits the anonymous rate limit on shared runners without it.

## 5. Artifacts

Output directory: `apps/electron/release/`. Names are static (no version in the file name) and
must not change between releases: `latest*.yml`, the install scripts and the docs refer to them.

| File | Platform | What it is | Attach to release |
|---|---|---|---|
| `Muskeg-Hub-x64.exe` | Windows | NSIS installer (unsigned in 1.0.x) | **Yes** |
| `Muskeg-Hub-x64.exe.blockmap` | Windows | Block map for differential downloads | **Yes** |
| `latest.yml` | Windows | Update manifest: version, file name, sha512, size | **Yes** |
| `Muskeg-Hub-x86_64.AppImage` | Linux | AppImage (block map embedded in the file) | **Yes** |
| `latest-linux.yml` | Linux | Update manifest: version, file name, sha512, size, blockMapSize | **Yes** |
| `Muskeg-Hub-arm64.dmg`, `Muskeg-Hub-x64.dmg` | macOS | Signed and notarized drag-and-drop installers | Mac-enabled tags only |
| `Muskeg-Hub-arm64.zip`, `Muskeg-Hub-x64.zip` | macOS | The matching Developer ID-signed app bundles for future full-file updates | Mac-enabled tags only |
| `latest-mac.yml` | macOS | One manifest naming both ZIPs with SHA-512 and byte sizes | Mac-enabled tags only |
| `SHA256SUMS` | — | SHA-256 of every other released asset, made by the workflow | **Yes** |
| `win-unpacked/`, `linux-unpacked/`, `builder-*.yml`, `builder-debug.yml` | both | build intermediates | No |
| Mac blockmaps, per-architecture builder manifests, unpacked apps | macOS | Build intermediates | No |

`scripts/release/release-inventory.ts` selects the inventory from the resolved tag. Exactly
`v1.0.5` and `v1.0.6` use `scripts/release/assets-windows-linux.txt`, the same six asset names as published
`v1.0.4`, including `SHA256SUMS`. Every other valid tag processed by this workflow takes the
Mac-enabled path and uses all 11 entries in `scripts/release/assets.txt`. Missing signing
authorization or credentials fail the Mac-enabled tag path.

Notes:

- The AppImage name uses electron-builder's Linux arch name (`x86_64`, not `x64`). Don't rename it
  after the build: `latest-linux.yml` names the file, and the updater downloads exactly that name.
  (Installed AppImages are replaced in place whatever their local file name, as long as that name
  has no version number in it.)
- Both `latest.yml` and `latest-linux.yml` reference their installer by bare file name and carry
  its sha512. Upload the files exactly as built. Changing an installer after the build (re-signing,
  re-zipping) breaks its sha512 and every update fails.
- Each yml must say `version: X.Y.Z` matching the tag (`release:check --manifest` verifies all of this).
- Keep old releases' assets: Windows differential updates fetch the *installed* version's
  `.blockmap` from its release (falling back to a full download if it is gone).

The packaged `resources/app-update.yml` (inside the installer, written by electron-builder) is:

```yaml
owner: tunwinlat
repo: muskeg-hub
provider: github
updaterCacheDirName: muskeg-hub-updater
```

Nothing else: no token (the repo is public), no `publisherName` (unsigned). The build scripts print
it; `release:check --app-update-yml` enforces it.

## 6. Release workflow

`.github/workflows/release.yml` implements this section; the security requirements behind it are in
section 11.

### Triggers

| Trigger | What runs | Release environment, release, attestations |
|---|---|---|
| Push of exactly `v1.0.5` (only the owner can create `v*` tags) | gate → Windows and Linux builds → assemble → **publish** → post-release | `release` approval |
| Push of exactly `v1.0.6` | gate → Windows and Linux builds → assemble → **publish** → post-release | Signed Windows 11 installed acceptance and `release` approval |
| Push of any other valid release tag | gate → Windows and Linux builds and protected Mac signing → assemble → **publish** → post-release | Separate `macos-signing` and `release` approvals |
| `workflow_dispatch` (Actions → Release → Run workflow), from any branch | gate → build → assemble for `v` + the root `package.json` version. Versions 1.0.5 and 1.0.6 build Windows and Linux. Other valid versions also build ad hoc Mac packages | No environment, release or attestations |

There is no re-run-from-dispatch mode: to retry a failed tag release, re-run the failed jobs of that
tag's run (section "Re-running" below). Concurrency is one run per ref, never cancelled.

### Runners, permissions and pinning

- GitHub-hosted runners only (`ubuntu-latest`, `windows-latest`, `macos-15` for Apple Silicon,
  and `macos-26-intel` for Intel). The Apple Silicon build and fresh-install verification use
  the native macOS 15 image after repeated macOS 26 runner cancellations before jobs were assigned.
  Automated Apple Silicon coverage is on macOS 15. macOS 26 on Apple Silicon remains a manual
  check. Every action, including `actions/*`, is pinned to a full commit SHA with a `# vX.Y.Z`
  comment. No `actions/cache` and no
  setup-action caches (cache poisoning); every run installs from scratch with
  `bun install --frozen-lockfile`. Bun `1.3.10` (same as `validate.yml`), Node.js 22.
- Workflow-level `permissions: {}`. `gate`, `build`, `assemble`: `contents: read`.
  `publish` only: `contents: write`, `id-token: write`, `attestations: write`, in the `release`
  environment. `post-release`: `contents: read`, `attestations: read`.
- Checkouts use `persist-credentials: false`. The build steps' environment has no token and no
  secret (section 4).

### Jobs

1. **gate** (ubuntu): resolves the tag (the pushed tag, or `v<package.json version>` for a dry run);
   on a tag push, checks the tagged commit is in the default branch's history; then
   `bun run --silent release:check "$TAG" > release-notes.md` and uploads `release-notes.md` as
   the `release-notes` artifact. It resolves the platform path from the exact tag for both triggers.
2. **build** (matrix, `fail-fast: true`): `windows-latest` runs `build-win.ps1`, `ubuntu-latest`
   runs `build-linux.sh x64` (both `--publish never`). Around the build, in order:
   - `release:check-env --forbid-github-token` (environment guard) before installing anything;
   - after the build, `release:check "$TAG" --app-update-yml …/{win,linux}-unpacked/resources/app-update.yml --manifest …/latest{,-linux}.yml`;
   - `release:check-env --scan …/{win,linux}-unpacked/resources`;
   - a bundle check: `app-update.yml`, `main.cjs`, `interceptor.cjs`, `mcp-bridge.mjs`, the renderer,
     the Pi agent server bundle, the WhatsApp worker, the Claude Agent SDK core and native binary
     (> 50 MB), ripgrep and the bundled Bun are all in the unpacked app.

   Uploads `build-windows-x64` (`Muskeg-Hub-x64.exe`, `.exe.blockmap`, `latest.yml`) and
   `build-linux-x64` (`Muskeg-Hub-x86_64.AppImage`, `latest-linux.yml`).
   For Mac-enabled tags, the Mac matrix uses native builders and checks `uname -m`. Dispatch jobs
   build ad hoc signed DMGs and ZIPs with no distribution environment. Tagged jobs stage the app without
   distribution credentials, check the exact remote tag, then sign and notarize in
   `macos-signing`. Both paths validate packaged Mach-O files, the embedded feed, and the
   installed DMG on each architecture. Release evidence records deployment targets. The
   GitHub runner OS versions do not establish a minimum supported macOS version.
3. **assemble** (ubuntu): downloads the Windows and Linux artifacts and checks both updater
   manifests. For Mac-enabled tags, it also stages each Mac archive by its exact build artifact
   name, verifies that it contains exactly its own nonempty DMG and ZIP before extraction, and
   generates `latest-mac.yml` from the final ZIPs. Stable names let failed-job retries reuse the
   successful architecture's build. Assembly writes `SHA256SUMS` and requires the exact inventory
   for the tag (section 5). It uploads `release-assets` and sends the checksum file's own digest
   to publish and public verification. A dry run ends after assembly.
4. **publish** (ubuntu, `release` environment, tag pushes only; starts after the owner approves):
   1. Re-verifies the downloaded assets: `SHA256SUMS` has the digest assemble output, then
      `sha256sum -c SHA256SUMS`, the exact asset inventory for the tag, and the Windows and Linux
      manifests via `release:check --manifest`. Mac-enabled tags also check `latest-mac.yml`
      against both final ZIPs. Checks that `refs/tags/vX.Y.Z` (dereferenced if annotated) still
      points at the built commit.
   2. For v1.0.6, verifies the signed Windows 11 installed acceptance receipt against the
      exact tagged build before attesting or writing anything to the release.
      Then runs `actions/attest-build-provenance` on all release assets.
   3. Refuses if a published release already exists for the tag; re-uses an existing **draft**
      (from an earlier attempt), resetting its title and body and dropping assets outside the inventory.
   4. Otherwise creates the draft:
      `gh release create "$TAG" --draft --verify-tag --title "Muskeg Hub X.Y.Z" --notes-file release-notes.md`.
      `--verify-tag`: the workflow never creates a tag.
   5. Uploads the release assets (`gh release upload "$TAG" … --clobber`).
   6. Re-downloads the draft's assets into a fresh directory and checks the `SHA256SUMS` digest
      again. Verifies all payload hashes and manifests, the exact asset names, draft status, and
      that the body equals `release-notes.md`.
   7. Publishes: `gh release edit "$TAG" --draft=false --prerelease=false --latest`.

   Assets go up before publishing for two reasons: installed apps poll every 6 hours, and a published
   Latest release without its `latest.yml` makes every check fail with "Cannot find latest.yml"; and
   with immutable releases on, assets can't be added or changed after publishing.
5. **post-release** (ubuntu): section 9 checks 1–2. `github.com/…/releases/latest` redirects to
   the tag (retried for up to 5 minutes); the API shows the release not draft, not prerelease,
   Latest, with the exact asset inventory for the tag. Anonymous downloads pass checksum and
   manifest verification for the included platforms. `gh attestation verify` passes for all
   release assets, with the signer workflow
   `.github/workflows/release.yml`, source ref `refs/tags/vX.Y.Z` and no self-hosted runners.

**Required end state:** release `vX.Y.Z` is published, not a draft, not a prerelease, marked Latest,
has the exact assets with provenance attestations, and its body equals
`apps/electron/resources/release-notes/X.Y.Z.md` at the tagged commit.

### Owner's release steps for authorized publication

1. Merge the version-bump PR (section 1: all 14 package.json files, `bun.lock`, `X.Y.Z.md`, `next.md`
   reset, README and issue-template version) into `main`. `validate.yml` must be green.
2. Optional but recommended: run a dry run on `main` (Actions → Release → Run workflow). Wait for it
   to go green and check the `release-assets` inventory and hashes. For versions 1.0.5 and 1.0.6, expect six
   assets and skipped Mac jobs. For later Mac-enabled versions, check both native Mac builds and all
   11 assets. The ad hoc Mac builds qualify packaging and fresh installs.
3. For a Mac-enabled tag, complete the Mac signing setup below and authorize the exact upcoming tag.
   Tag the merged commit on `main` and push the tag:
   ```bash
   git fetch origin && git checkout origin/main
   bun run --silent release:check vX.Y.Z > /dev/null    # same gate the workflow runs
   git tag -a vX.Y.Z -m "Muskeg Hub X.Y.Z"
   git push origin vX.Y.Z
   ```
4. Review the exact tagged commit. For a Mac-enabled tag, approve the `macos-signing` deployment
   and wait for both architectures to pass signing and verification. Wait for builds and assembly
   to pass for the selected inventory. For v1.0.6, complete the installed acceptance below.
   Then approve the `publish` deployment
   (the run page → Review deployments → `release` → Approve). Don't approve if anything before it
   failed or looks wrong; leaving it pending publishes nothing.
5. Wait for `post-release` to go green, then do the installed-app checks in section 9 and run
   Release path verification for the platforms in the published release.

### v1.0.6 Windows 11 installed acceptance

The branch rehearsal ends with artifacts. From the exact branch head, dispatch
`gh workflow run release.yml -R tunwinlat/muskeg-hub --ref release/1.0.6` and confirm that the
run's head SHA matches the intended commit. Use those artifacts to rehearse the checks on a
disposable host. The resulting evidence applies to that branch build.

Use an authorized disposable Windows 11 x64 workstation or VM. Collect `Caption`,
`BuildNumber` and `ProductType` from `Get-CimInstance Win32_OperatingSystem`, and record
the OS architecture. Windows Server can share the same build number, so the gate also requires
the Windows 11 caption and workstation product type. A GitHub-hosted Windows Server dry run
can produce fixture results and packaging evidence.

1. For an authorized release, download `release-assets` from the **tag push run** after
   assembly. Compare the SHA-256 of its `SHA256SUMS` with the digest in the assembly
   summary, verify all payloads and manifests, and record the SHA-256 of the installer
   and `latest.yml`. The publish job resolves the exact remote tag through any annotated
   tag objects and checks that the resulting commit is the gate commit and the publish checkout.
2. Install the exact x64 NSIS candidate under a disposable standard user, with a clean profile,
   a normal embedded local workspace and no remote-server configuration. Run deterministic
   fixtures with synthetic data and no real provider credentials. Use an approved fixture only
   when it drives the production install, auth, model, or session path being checked, with the
   normal sandbox, permissions and cleanup in effect. Independently qualify real vendor
   interoperability when real-account testing is authorized. Repeat the upgrade path
   using the published v1.0.5 installer as the baseline and the exact candidate as the upgrade.
   Preserve redacted evidence for every row, including expected denials and absence of side effects.
   A provider unavailable in the tagged commit leaves its positive acceptance row incomplete.

   | Receipt row | Evidence |
   |---|---|
   | `clean-standalone-install` | Per-user install, version, normal UI and embedded local workspace |
   | `claude-local-turn`, `pi-local-turn` | A completed deterministic turn per provider through the installed app |
   | `permission-modes` | Allowed and refused operations in each permission mode |
   | `private-isolation` | Private access while authorized and denial across lock, scope changes and restart where supported |
   | `workspace-scope` | Local scope admission, refusal across workspace boundaries and correct behavior after workspace switches |
   | `app-updater-download-and-integrity` | Published v1.0.5 downloads the exact candidate in-app. Record the pending installer's SHA-256 and the exact served manifest SHA-256; compare the pending file's SHA-512 with that manifest |
   | `app-updater-rejects-invalid-download` | Same updater rejects bytes that fail the candidate manifest's integrity check without installing; the baseline still launches with its data intact |
   | `app-updater-restart-and-state` | **Restart to update** runs NSIS, relaunches from the same install path at the candidate version, retains settings, workspaces and history, shows the bundled notes and leaves one uninstall entry |
   | `app-updater-up-to-date` | The candidate recognizes the same local feed version as current and shuts down cleanly |

   For **each** native provider, prefix every row below with `codex-`, `antigravity-` or
   `muse-`. Record outcome and exact runtime version. Account status and denial fixtures are
   supplementary to completed installed turns.

   | Receipt row suffix | Evidence |
   |---|---|
   | `safe-install` | Normal local setup verifies and stages the pinned executable under its permitted scope; invalid or untrusted inputs are refused |
   | `safe-update`, `rollback` | Successful managed update; rejected or interrupted update leaves or restores a usable verified installation and refuses unverified bytes |
   | `login`, `models` | Synthetic sign-in reaches the installed provider bridge through the normal auth path, then the saved connection lists and selects models |
   | `local-turn` | A completed deterministic turn through the installed app, without remote workspace configuration |
   | `cancel-descendant-drain` | Stop reaches the provider and independent process observations show its child processes exit within the deadline |
   | `cold-resume` | A normal new app process resumes the exact saved conversation |
   | `sign-out-cleanup` | Sign-out removes the synthetic account state, drains provider processes and refuses subsequent account-dependent work |
   | `permission-modes`, `private-isolation`, `workspace-scope` | The provider respects allowed and denied operations, Private lock and access lifetime, and workspace switches and boundaries |

   For the app updater rows, serve the **exact** Windows binaries and `latest.yml` over
   loopback in the disposable Windows guest with external egress blocked. For example, point
   `python -m http.server 9238 --bind 127.0.0.1 --directory <isolated-assets>` at a copy
   of the verified artifacts. On the disposable installed baseline, save its original
   `resources/app-update.yml`. In that installed copy set `provider: generic`,
   `url: http://127.0.0.1:9238/` and `updaterCacheDirName: muskeg-hub-updater` before the
   updater check. Exercise the real app updater through **Check for updates** and
   **Restart to update**. Compare its pending download to the candidate before accepting
   the update. Run the corrupt-response case from a separate clean baseline profile
   with the same manifest and different served installer bytes. For the up-to-date check
   point the disposable installed candidate at the same loopback feed after verifying its
   original packaged feed. Restore original feed files on retained installations. This
   procedure exercises the in-app NSIS update path and full download using exact installer
   bytes, with GitHub feed verification covered by the package checks and the post-release
   verification.

3. The release owner reviews the exact candidate, the supported provider matrix and the
   retained evidence before authorizing the acceptance signer. The signer prepares a UTF-8 JSON
   receipt with `schema: 1`, `tag: "v1.0.6"`, `kind: "installed-windows11-acceptance"`,
   `repository`, `commit`, `runId` (as a string), `installerSha256`, `manifestSha256`, `sumsSha256`, and
   `baselineInstallerSha256`. Include an `os` object with `caption`, `build` and
   `productType` as numbers for the latter two, and `architecture: "x64"`. In `updater`
   include `feed: "isolated-loopback"`, `downloadedInstallerSha256` from the observed
   updater download and `servedManifestSha256` from the loopback feed. Under `checks`,
   include each named row with `result: "pass"` and the lowercase `evidenceSha256` of its
   retained evidence. Incomplete, skipped, failed or unverified coverage blocks publication.
4. Sign the reviewed file with the authorized Ed25519 acceptance key using
   `ssh-keygen -Y sign -f <acceptance-private-key> -n windows-acceptance@muskeg-hub receipt.json`.
   The private key stays with the signer. The release owner sets the approved public key
   (the `ssh-ed25519` type and key data) as `WINDOWS_ACCEPTANCE_SIGNER_KEY` in the existing
   protected `release` environment. Store the exact receipt and signature as single-line
   Base64 in that environment's `WINDOWS_ACCEPTANCE_RECEIPT_B64` and
   `WINDOWS_ACCEPTANCE_SIGNATURE_B64` secrets. Keep the signer key and receipt out of branch
   inputs and keep the environment approval in place.
5. Approve the existing protected deployment only after the signed receipt is available.
   Publication requires a valid signature and a receipt matching the repository, tag commit,
   run ID, installer and full checksum set. If the receipt step failed, correct the issue and
   re-run **failed jobs** of the same tag run while its assembly artifact is retained. Repeat
   qualification if those asset bytes change. Use the gated Release workflow for v1.0.6
   publication, including recovery.

### Re-running

- A failure **before** `publish` (gate, build, assemble): nothing was published. Fix the cause. If
  the fix needs a code change, the tag can't move (section 1): bump to the next patch version and
  tag that. If it was transient (runner, network), "Re-run failed jobs".
- A failure **inside** `publish` before its last step leaves at most a **draft** (invisible to
  apps). "Re-run failed jobs" re-uses the draft. Attestations from the earlier attempt stay; the
  new attempt adds its own for the same digests.
- A failure in `post-release` means the release is published. Investigate with section 9; if it is
  really broken, see section 10.

## 7. Channels and prereleases

- One channel, `latest`. No beta channel and no channel picker in 1.0.x.
- Stable apps (version without a prerelease suffix) run with `allowPrerelease = false`. They read
  `https://github.com/tunwinlat/muskeg-hub/releases/latest`, the single release GitHub marks
  **Latest**, and download that release's `latest.yml`/`latest-linux.yml`. Drafts and prereleases are
  invisible to them, and so is any published release that isn't marked Latest.
- `allowDowngrade = false`: apps never install a version lower than their own.
- The prerelease flag must match the tag: a tag without a semver suffix is published with
  `--prerelease=false`, a suffixed tag (later) with `--prerelease` and never `--latest`.
- `release:check` rejects prerelease tags (`v1.1.0-beta.1`). To add a beta line later: allow the tag
  format in `check-release.ts`, publish such tags as prereleases, and decide whether beta builds read
  `beta.yml` (needs `generateUpdatesFilesForAllChannels` or a channel in the build) or the default
  `latest.yml`. Apps with a prerelease version set `allowPrerelease = true` and see prereleases too
  (electron-updater's GitHub provider then walks the releases feed instead of `/releases/latest`).

## 8. Signing

**Windows installers and Linux AppImages remain unsigned.**

- Windows: SmartScreen shows "Windows protected your PC" when a browser-downloaded installer runs for
  the first time (More info → Run anyway). In-app updates install silently: electron-updater
  downloads them itself, so they carry no mark-of-the-web, and per-user installs need no UAC prompt.
- Update integrity comes from the sha512 in `latest.yml`/`latest-linux.yml`, fetched over HTTPS from
  github.com, plus the release controls in section 11. No signature is checked: the packaged
  `app-update.yml` has no `publisherName`, so electron-updater skips Windows signature verification.
- While builds are unsigned, `electron-builder.yml` must not set `win.signtoolOptions.publisherName`,
  `win.azureSignOptions` or `win.verifyUpdateCodeSignature` (enforced by
  `apps/electron/scripts/__tests__/packaging-identity.test.ts` and
  `scripts/release/__tests__/install-identity.test.ts`). A `publisherName` in `app-update.yml` would
  make the app reject every unsigned update.
- **Never set `verifyUpdateCodeSignature: false`**, now or later. It turns off the only check that
  binds updates to the publisher once signing exists.
- Linux: AppImages are not signed; nothing changes for updates.
- macOS tagged distribution requires Developer ID Application signing and Apple notarization for
  both architectures. Mac in-app updates stay disabled pending a signed upgrade rehearsal.

### Mac command-line installer

Use this path when the selected release publishes signed Mac ZIPs.

`scripts/install-app.sh` selects the exact ZIP for the hardware. An Intel Mac selects
`Muskeg-Hub-x64.zip`. An Apple Silicon Mac selects `Muskeg-Hub-arm64.zip`, including from a
terminal running under Rosetta. The script needs Apple Command Line Tools for architecture and
stapled-ticket checks. It stages the candidate beside the current installation, verifies its
release digest, Developer ID Application signature, bundle identity, stapled ticket and Gatekeeper
assessment, then replaces the app. When the current app has a valid Developer ID Application
signature for Muskeg Hub, the candidate must use the same Apple Team ID. First installs rely on
the official GitHub release and Apple verification. Unsigned or unstapled downloads cannot be
installed with this script.

### Protected Mac distribution setup

The repository owner creates the `macos-signing` environment with required reviewers and a
custom deployment tag policy limited to release tags. Disable administrator bypass and prevent
self-review where reviewer availability permits. Keep Apple credentials exclusively in that
environment. Use environment secrets `MACOS_SIGNING_ENABLED` (set to `true`),
`MACOS_SIGNING_TEAM_ID`, `CSC_LINK` (base64 Developer ID Application P12),
`CSC_KEY_PASSWORD`, `APPLE_API_KEY_BASE64`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`.
Provision these through GitHub's environment secret UI. Use a repository variable
`MACOS_SIGNING_TEAM_ID` containing the public Team ID for independent post-release verification.
Set repository variable `MACOS_SIGNING_RELEASE_TAG` to the exact release tag before pushing it
and clear it once that release is complete. The workflow requires that single-tag authorization
and checks the environment's public protection metadata before entering it. The signing job
fails on missing inputs or a failed signature, Apple submission, stapler, or Gatekeeper check.

After a Mac-enabled release is published and marked Latest, run **Release path verification**
with `platforms=macos`, `to_version` set to Latest, and `require_jump=false`. It checks the public
DMG and ZIP hashes, Developer ID and notarization and launches a copied app on each native
architecture. Use `platforms=all` for Windows and Linux verification, including v1.0.5.

Before enabling Mac updates, run a separate owner-approved rehearsal of two signed test
versions on a throwaway feed. Use the same bundle identity and approved signing team for both.
Install the older signed DMG on each native architecture, seed profile and session data, then
publish the newer signed candidate to that feed and exercise check, download, restart and
relaunch with the preview runtime gate enabled only on the rehearsal branch. Verify the
matching ZIP, retained settings and sessions, and rejection of a wrong signer. Include a
Rosetta run on Apple Silicon if claiming the x64-to-arm64 migration. The first upgrade
qualification uses a signed rehearsal candidate as its baseline.
Mac-enabled release dry runs qualify ad hoc packaging and fresh installs.

### Migrating to signed Windows builds

Signing is a one-way door: after it, every release must be signed by an accepted publisher.

1. Sign inside electron-builder (`win.azureSignOptions`, or a `win.signtoolOptions.sign` hook), so
   `latest.yml` hashes the signed installer. Never sign the `.exe` after electron-builder has run
   (upstream's old workflow did; it breaks the sha512 of every update).
2. Pin the accepted publishers explicitly in `electron-builder.yml`:
   ```yaml
   win:
     signtoolOptions:
       publisherName:
         - "<CN of the current certificate>"
         - "<CN of the next certificate, added before rotating>"
   ```
   (Without it, electron-builder writes the current certificate's CN into `app-update.yml` by itself;
   an explicit list makes rotation planned instead of accidental.)
3. Update the release checks in the same change: the build steps call `release:check` with one
   `--publisher-name` per listed CN, and the identity tests expect the list instead of "unset".
4. From the first signed release on, **never ship an unsigned build**: installed apps with a
   `publisherName` reject it ("not signed by the application owner") and stay on their version.
   Apps still on an unsigned version have no `publisherName` and accept the first signed update.
5. Certificate rotation: release at least one version (signed with the current certificate) whose
   list already contains the next CN, let it reach users, then switch certificates. Dropping the old
   CN from the list is safe only after that.
6. Signing removes the SmartScreen warning once the certificate has reputation.

## 9. Verifying a release

### Network endpoints

Update checks contact only GitHub over HTTPS, without credentials:

| Host | Requests |
|---|---|
| `github.com` | `/tunwinlat/muskeg-hub/releases.atom` (release list and notes), `/tunwinlat/muskeg-hub/releases/latest` (which tag is Latest), `/tunwinlat/muskeg-hub/releases/download/vX.Y.Z/<file>` (manifests, blockmaps, installers; answered with a redirect) |
| `release-assets.githubusercontent.com` (older: `objects.githubusercontent.com`) | GitHub's release-asset CDN: the redirect target for every `releases/download/…` request |

Firewalls or proxies that should allow updates must allow both. `api.github.com` is not used (the
provider avoids the API rate limit for github.com).

### Checks

From any machine, right after publishing (automate 1–2 in the workflow):

1. Latest points at the new tag:
   `curl -sI https://github.com/tunwinlat/muskeg-hub/releases/latest | grep -i '^location:'`
   → `…/releases/tag/vX.Y.Z`.
2. Check the exact asset inventory (section 5), payload hashes, manifests and provenance.
   Run this example from the v1.0.5 source checkout.
   ```bash
   (
     set -e
     mkdir verify
     gh release download v1.0.5 -R tunwinlat/muskeg-hub -D verify
     bun scripts/release/release-inventory.ts check v1.0.5 verify
     bun run --silent release:check v1.0.5 --manifest verify/latest.yml --manifest verify/latest-linux.yml
     cd verify
     sha256sum -c SHA256SUMS
     for asset in *; do
       gh attestation verify "$asset" -R tunwinlat/muskeg-hub \
         --signer-workflow tunwinlat/muskeg-hub/.github/workflows/release.yml \
         --source-ref refs/tags/v1.0.5 --deny-self-hosted-runners
     done
   )
   ```
   For a Mac-enabled tag, also check `latest-mac.yml` against both ZIPs and run the native signed
   fresh-install verification in section 8.

From an installed app (first done with 1.0.1 → 1.0.2):

3. Install the previous version (Windows: run `Muskeg-Hub-x64.exe`; Linux: `chmod +x` the AppImage
   and run it, or use `scripts/install-app.sh`). To get updater logs, start it with
   `CRAFT_IS_PACKAGED=false` in the environment (Electron consumes `--debug` itself); logs go to
   `<userData>/logs/main.log` (`%APPDATA%\Muskeg Hub\logs\` on Windows, `~/.config/Muskeg Hub/logs/`
   on Linux; installs from before the rebrand may still use the `Craft Agents` folder).
4. Settings → About → Check for updates (or wait about 10 seconds after launch). Expected: the
   requests in the endpoint table above, then the new version is found and downloads with progress,
   into `%LOCALAPPDATA%\muskeg-hub-updater\pending\` (Windows) or
   `~/.cache/muskeg-hub-updater/pending/` (Linux).
5. Restart to update. Expected: the app restarts as X.Y.Z (Settings → About), same install directory
   (`%LOCALAPPDATA%\Programs\muskeg-hub\` on Windows; same AppImage path on Linux), settings,
   workspaces and sessions intact, What's New shows the X.Y.Z notes. Only "Restart to update"
   relaunches the app: a plain quit installs the downloaded update silently without relaunching,
   and the next manual start runs X.Y.Z.
6. A machine already on X.Y.Z reports "up to date". A machine with `MUSKEG_DISABLE_UPDATES=1`, a
   macOS build, a deb/tar run or a dev build makes no update requests at all.

For 1.0.1 itself (nothing older can update to it): steps 1–2, plus a fresh install of each
installer, and step 6 ("up to date") on the installed 1.0.1.

## 10. Rolling back a bad release

electron-updater never downgrades, so users who already installed a bad version stay on it until a
newer version ships. With immutable releases (section 11) the bad release's assets and tag can't be
changed either. Rolling back means stopping the spread, then fixing forward.

1. **Stop the spread** (takes effect at the next check, at most about 6 hours later): mark the
   previous good release as Latest (`gh release edit vPREV --latest`, or "Set as the latest release"
   in the UI). Apps then see vPREV as latest: nobody new updates to the bad version, and apps already
   on it see nothing newer. Optionally also mark the bad release as a prerelease
   (`gh release edit vBAD --prerelease --latest=false`) so it can't become Latest again by accident.
   *Verified in a scratch repository with immutable releases on (December 2026):* on published,
   immutable releases the **Latest flag and the prerelease flag can still be changed**, and so can
   the title. Uploading or deleting assets is refused (HTTP 422, "Cannot upload assets to an
   immutable release" / "Cannot delete asset from an immutable release"), and the assets and
   `immutable` state are unchanged by flag edits. `/releases/latest` followed a Latest change within
   seconds once and after about 2 minutes another time: check the redirect
   (`curl -sI https://github.com/tunwinlat/muskeg-hub/releases/latest`) before relying on it. When
   editing any release other than the one that should be Latest, pass `--latest=false` so the edit
   can't move Latest. Deleting the bad release stays a last resort (its tag name can never be reused).
2. Never leave a release marked Latest without its `latest.yml`/`latest-linux.yml`: every app would
   show an update error ("Cannot find latest.yml"). (Immutable releases already prevent deleting
   assets from a published release.)
3. **Fix forward:** release `X.Y.(Z+1)` with the fix through the normal process. It becomes Latest
   and updates everyone, including users on the bad version.
4. An app already stuck on a bad version that can't update: reinstall the good version manually
   (Windows: run the older installer, which installs over it; Linux: replace the AppImage).

Staged rollout: electron-updater honours `stagingPercentage: N` in `latest.yml`/`latest-linux.yml`
(offers the update to about N% of installs). With immutable releases it must be set before
publishing and can't be raised afterwards, so a staged rollout would need a follow-up release to
reach everyone. Not used for 1.0.x.

### Upgrade notes and rollback: credentials file, Web UI sessions

Builds that include the identifier rename change two things on disk. Put them in the release notes
and use them when a user must go back to an older build.

- **Upgrade the desktop app and the headless server together.** Never run an older build against a
  config directory that a newer build has already migrated: the older build cannot read the new
  `credentials.enc`, takes it for damaged and **deletes it**. A desktop app and a server that share
  one config directory must therefore move to the new version at the same time.
- **`credentials.enc` migrates on first start.** The file moves to the current format (magic
  `MUSKEG1`, key label `muskeg-hub-v3`). Before rewriting it, the app copies the original bytes to
  `credentials.enc.legacy-craft-v2.bak` (or `-v1.bak` for a very old file) in the same directory,
  mode 0600, and checks the copy. An existing backup is never overwritten: if it holds other bytes
  (from an earlier upgrade and rollback), the new copy is named
  `credentials.enc.legacy-craft-v2.<first 8 hex of its SHA-256>.bak`. Every write goes through a
  temp file that is read back and decrypted before it replaces the file, so a full disk cannot
  leave a truncated `credentials.enc`. If the migration cannot write, the app still uses the
  credentials and tries again at the next start. An already migrated file is left alone.
- **Unreadable files are kept, not deleted.** A `credentials.enc` that no key version can read
  (damaged, truncated, from another machine) is renamed to
  `credentials.enc.corrupt-<UTC time>-<random>` (mode 0600), the app logs one warning with the
  reason and path, and it starts with no stored credentials. These files are never pruned
  automatically (if the cause keeps flipping, the oldest one may be the only copy of the real
  credentials); they stay until the user deletes them or logs out.
- **Rollback.** Stop every process that uses the config directory (desktop app and server), then
  restore the backup and start the older build:
  `cp credentials.enc.legacy-craft-v2.bak credentials.enc && chmod 600 credentials.enc` (use the
  `-v1` or hash-named backup if that is the one you need). **Credentials added after the upgrade are
  not in the backup and are lost on rollback**; enter them again.
- **The backup keeps the old secrets until it is deleted.** `credentials.enc.legacy-craft-*.bak`,
  `credentials.enc.corrupt-*` and stray `credentials.enc.*.tmp` files hold the same secrets as the
  live file (the app keeps agents from reading them). Logout removes all of them. Delete the
  backup yourself once you are sure you will not roll back.
- **Web UI sessions end once.** The session-cookie signing label changed, so every browser has to
  sign in again after the first start. There is no compatibility mode, and rolling back restores
  the old label with the same effect.

## 11. Release security checklist

Do once (repository/account setup), and re-check before each release:

- [ ] **Account:** 2FA with a passkey or security key on the owner account; collaborators with
      write or admin access kept to the minimum.
- [ ] **Tag ruleset** on `refs/tags/v*`: creation, updates, deletions and force pushes are blocked
      for everyone except the Admin role (bypass). The release workflow never creates tags
      (`gh release create --verify-tag`); the owner pushes the tag.
- [ ] **Immutable releases** enabled for the repository (Settings → General → Releases): published
      releases' assets and tags can't be changed or deleted.
- [ ] **Runners and actions:** GitHub-hosted runners only; every third-party action pinned to a full
      commit SHA (Dependabot may bump the SHA in a reviewed PR).
- [ ] **Least privilege:** build jobs `contents: read`; only the publish job has `contents: write`
      (plus `id-token: write`, `attestations: write`), and it runs in a protected **`release`**
      environment (required reviewer: the owner; deployment branches/tags limited to `v*`).
- [ ] **Release flow:** draft → upload the exact inventory for the tag → re-download and verify
      `SHA256SUMS`, every included manifest and the exact asset names → publish (sections 5–6).
- [ ] **Provenance:** `actions/attest-build-provenance` on all release assets; verifiable with
      `gh attestation verify <file> -R tunwinlat/muskeg-hub`.
- [ ] **Version integrity:** tag == every package version (`release:check`); prerelease flag matches
      the semver suffix (no suffix → not a prerelease).
- [ ] **Build inputs:** only publishable values in the build environment, no `.env` (section 4);
      packaged `app-update.yml` contains only provider/owner/repo/updaterCacheDirName
      (`release:check --app-update-yml`).
- [ ] **Signing:** the unsigned Windows build omits `publisherName`. Keep signature verification
      enabled. For Mac-enabled tags, require Developer ID signing, notarization and separate
      environment approvals (sections 6 and 8).

### Dependency security updates

Dependabot **alerts** are on; Dependabot **security updates** (automatic PRs) are off, and
`.github/dependabot.yml` only opens version-update PRs for GitHub Actions. Dependabot edits
`package.json` but can't regenerate `bun.lock`, so its npm PRs fail `bun install --frozen-lockfile`
in CI (see #78). Vulnerable npm dependencies are fixed by hand in a normal PR that regenerates the
lockfile:

1. List the open alerts with their vulnerable and patched ranges:
   `gh api repos/tunwinlat/muskeg-hub/dependabot/alerts --paginate -q '.[] | select(.state=="open") | [.number,.dependency.package.name,.dependency.manifest_path,.security_vulnerability.vulnerable_version_range,.security_vulnerability.first_patched_version.identifier] | @tsv'`
2. Raise the declared range in **every** `package.json` that declares the package (root,
   `packages/*`, `apps/*`, including `peerDependencies` and `optionalDependencies` such as the
   `@img/sharp-*` platform packages). GitHub's dependency graph reads the declared ranges, not
   `bun.lock`, so a range that still admits a vulnerable version keeps the alert open. Remove a
   dependency that nothing imports instead of bumping it.
3. Regenerate `bun.lock` with the Bun version CI pins (`.github/workflows/validate.yml`): run
   `bun install`, never edit the lockfile by hand. Then look for vulnerable **transitive** copies,
   which raise no alert but still ship:
   `grep -nE '^    "([^"]*/)?<package>": \[' bun.lock`.
   If a parent's range blocks the fixed version, add a root `overrides` entry only when the fixed
   version is API-compatible with what the parent uses, and say why in the PR. Build-only copies
   (electron-builder, node-gyp, eslint) that can't be overridden safely are listed in the PR instead.
4. For major-version bumps, read the changelog, fix the code that uses the package and add tests.
   For packages with native binaries (sharp), the Release dry run below checks that the Windows x64
   and Linux x64 builds still package and start.
5. Check: `bun install --frozen-lockfile` in a clean checkout, `bun run typecheck:all`,
   `bun run lint`, `bun run test`, and a Release workflow dry run on the branch
   (`gh workflow run release.yml -R tunwinlat/muskeg-hub --ref <branch>`).
6. Add a Bug Fixes bullet to `next.md`. After the merge to `main` the alerts close by themselves;
   dismiss any that remain with a reason (for example, a build-time-only copy).

Electron upgrades are a separate PR: they also touch native modules, electron-builder and the
updater, so they need install and update checks on both platforms (section 9) on top of the dry run.

Current root `overrides` (remove an entry once its parents accept the patched version):

| Override | Why |
|---|---|
| `katex` | `rehype-katex` 7 declares `katex ^0.16.0`; KaTeX's prototype-pollution fix is in 0.18.2. |
| `sharp` | `@whiskeysockets/baileys` has an optional peer `sharp ^0.32.6` and uses it for WhatsApp media thumbnails; the libvips/libheif/librsvg fixes are in 0.35.x. |
| `zod` | Deduplicates the copies under `@modelcontextprotocol/sdk`, `@github/copilot-sdk` and `eslint-plugin-react-hooks` (all accept zod 4) onto the patched 4.6.x. |

## 12. Install identity (never change)

These values let version N update to N+1 in place. Changing any of them makes an update install as a
separate app, orphan downloaded updates or break the install scripts.
`scripts/release/__tests__/install-identity.test.ts` guards them.

| What | Value | Comes from |
|---|---|---|
| appId / Windows AppUserModelID | `ca.pocotech.muskeg-hub` | `appId` |
| Product / exe name | `Muskeg Hub` / `Muskeg Hub.exe` | `productName` |
| NSIS GUID (uninstall and install-location registry keys) | `634936fb-d71a-5523-a5ac-e81b481947e7` | `nsis.guid` (pinned; equals electron-builder's UUID v5 of the appId) |
| Windows install dir | `%LOCALAPPDATA%\Programs\muskeg-hub` | `extraMetadata.name` (one-click per-user NSIS uses the package name) |
| Updater cache dir | `%LOCALAPPDATA%\muskeg-hub-updater`, `~/.cache/muskeg-hub-updater` | `extraMetadata.name` → `updaterCacheDirName` in `app-update.yml` |
| Linux executable / desktop file | `muskeg-hub` / `muskeg-hub.desktop` | `linux.executableName`, `desktopName` |
| Artifact names | `Muskeg-Hub-x64.exe`, `Muskeg-Hub-x86_64.AppImage` | `artifactName: Muskeg-Hub-${arch}.${ext}` |
| Feed | GitHub `tunwinlat/muskeg-hub`, `v` tags | `publish` |

Why the package name is pinned with `extraMetadata.name`: without it electron-builder uses the
workspace name `@craft-agent/electron`, which becomes `@craft-agentelectron` for both the install
dir and the cache dir. Those are the same paths an upstream install uses, so the two
apps would overwrite each other's files.

Uninstall vs update on Windows: `nsis.deleteAppDataOnUninstall: true` removes
`%APPDATA%\Muskeg Hub` and `%APPDATA%\muskeg-hub` on a real uninstall only. During an update the
new installer runs the old uninstaller with `--updated`, which skips the deletion. User data in
`~/.craft-agent` is never touched by the installer or uninstaller.

Installs made before 1.0.1 with the same appId (local builds of the fork) keep their old install
directory: the installer reuses the `InstallLocation` it recorded under the same GUID.

## 13. Troubleshooting

| Symptom (app log / UI) | Likely cause | Fix |
|---|---|---|
| `Cannot find latest.yml in the latest release artifacts` | Release marked Latest has no yml | Mark a complete release Latest; release a fixed version |
| `sha512 checksum mismatch` | Installer changed after the build (re-signed, uploaded from another build) | Release a fixed version built and uploaded by the workflow |
| `Unable to find latest version on GitHub` | No published, non-prerelease release is marked Latest | Mark one Latest |
| `New version X is not signed by the application owner` | A `publisherName` reached `app-update.yml` while builds were unsigned, or an unsigned build after signing started | Release a correctly signed version (or, before signing starts, one without `publisherName`); affected installs may need a manual reinstall |
| Windows app updates but ends up installed twice | appId, GUID or install-dir name changed | Revert to the values in section 12 |
| Linux "updates not supported" | App not run as an AppImage (`APPIMAGE` unset), e.g. extracted or deb | Run the AppImage itself |
| Updates fail behind a firewall/proxy | `github.com` or the release-asset CDN blocked | Allow the hosts in section 9 |
| Windows installer crashes on first install, nothing installed (Event 1000: `System.dll` from `%TEMP%\nsy*.tmp`, `0xc0000005`, offset `0x1581`) | Installer built with electron-builder older than 26.12.0 (section 4, electron-builder #10296); a retry usually succeeds | Run the installer again; release a build that passes the "NSIS template has the first-install fix" build step |
| Document tools fail with `uv: not found` / `'uv' is not recognized` | `uv` is not installed or not on the `PATH` the app was started with (section 4) | Install `uv`, then restart the app (on Linux/macOS, from a session that has it on `PATH`) |

## Release path verification

Checks for the parts of the update path that a release build alone doesn't exercise
([#75](https://github.com/tunwinlat/muskeg-hub/issues/75)): a real install of the previous
version, the in-app update to the new one, and what users keep afterwards. Most of it runs on CI
(`.github/workflows/release-verify.yml`). The Windows 10 and 11 desktop install is the owner's job,
because GitHub's Windows runners are Windows Server images without SmartScreen.

| Check | How | Where |
|---|---|---|
| GUI (non-silent) NSIS install on real Windows 10 and 11, SmartScreen prompt | **Manual** (owner), see below. CI covers the same installer's one-click UI install on Windows Server 2025 (no SmartScreen, no Mark of the Web) | Owner's desktops; job `Windows NSIS (gui install, windows-2025)` |
| Silent NSIS install (`/S`) and in-app update | Automated | `Windows NSIS (silent install, windows-2022)` |
| AppImage launched through a real FUSE mount and updated in place. Host: runner with **libfuse2** installed (`libfuse2t64` on 24.04), because `from_tag` is the previous release, whose AppImage may have the legacy runtime (#90). Never `--appimage-extract-and-run` | Automated | `Linux AppImage (ubuntu-24.04)`, `Linux AppImage (ubuntu-22.04)` |
| AppImage of `to_version` launched directly on a **stock host** (#129): ubuntu-24.04 with `fuse3` and `/dev/fuse`, `libfuse2`/`libfuse2t64` purged and `libfuse.so.2` asserted unresolvable, no `APPIMAGE_EXTRACT_AND_RUN`. Fails on the `dlopen(): error loading libfuse.so.2` error, on a runtime that references `libfuse.so.2`, on a missing `/tmp/.mount_*` FUSE mount or if the app doesn't stay up | Automated | `Linux AppImage on a stock host (ubuntu-24.04, no libfuse2)`; also the `Stock-host launch` step of `Linux sandbox` for the AppImage built from the branch |
| AppImage built from the branch run with the AppArmor user-namespace restriction on (#89) | Automated | `AppImage sandbox on ubuntu-24.04` (`linux-sandbox.yml`): **fuse3, no libfuse2**, see "Linux sandbox check" |
| What's New shows the installed version's note after an update | Automated: the note is keyed to the new version, its text matches the GitHub release body, the unseen dot is back after the old note was seen, and the dialog renders it (screenshot in the evidence) | Four update jobs |
| Settings, workspaces and sessions survive the update | Automated: seeded on the old version through the app's own API (three non-default settings, a second workspace, a named session with notes, a renderer `localStorage` value), then read back on the new version | Four update jobs |
| Direct multi-version jump (for example 1.0.1 → 1.0.3) | Automated: set `require_jump=true` with an older `from_tag` and at least one stable published version in between | Four update jobs |
| "Up to date" on the new version, kill switch (`MUSKEG_DISABLE_UPDATES=1`) | Automated | Four update jobs |

### What a run does

`release-verify.yml` is `workflow_dispatch` only. It has `contents: read` and uses the token
for release metadata and downloads. The Mac job also has `attestations: read`. The installed
app runs without the token.

Use `platforms=macos` only when the stable Latest release includes signed Mac assets. Keep
`require_jump=false`. The Mac mode uses the target release only. Each native runner checks the
GitHub release asset digest and the tagged release workflow's Sigstore
provenance for `SHA256SUMS`. The job checks the downloaded Mac manifest, both ZIPs and its own
DMG against the API digests and authenticated checksum entries. It checks `latest-mac.yml` against
both ZIPs' exact names, sizes and SHA-512 digests and the target version. It then verifies the
selected DMG and ZIP's distribution signatures, notarization and app version before the fresh
install smoke test. Missing metadata, provenance or inconsistent bytes fail verification before
the app is launched.

The update preflight checks that `from_tag` (`vX.Y.Z`) and `to_version` (`X.Y.Z`) are stable
published releases, the base version is older, and the target is GitHub Latest. Set
`require_jump=true` to require another stable published version between the two. Drafts,
prereleases and missing releases cannot satisfy that check. Set `preflight_only=true` to run
just the metadata check, without downloading installers or launching apps. Both flags apply to
`platforms=all`, `linux` and `windows`. The `linux-stock-host` selection only tests a fresh launch
of `to_version` and does not use the base tag or Latest.

Each update job runs on a fresh runner:

1. Downloads the `from_tag` installer and `SHA256SUMS`, plus the new release's manifest and body,
   and checks the installer hash.
2. Installs it like a user would. On Windows: the one-click UI install or `/S` into
   `%LOCALAPPDATA%\Programs\muskeg-hub`, with one uninstall entry. On Linux: a file in
   `~/Applications` started directly, so the AppImage runtime mounts it with FUSE (the job checks
   the `/tmp/.mount_*` FUSE mount and `APPIMAGE`). It also checks that the embedded feed
   (`app-update.yml`) points at this repository.
3. Starts the app with `--remote-debugging-port` on 127.0.0.1 and drives it through
   `window.electronAPI` (`scripts/release/verify/cdp.mjs`). It clicks "Setup later" on first run,
   seeds the data above and opens What's New on the old version, which marks it seen.
4. Waits until the app has found and downloaded `to_version` by itself, and checks that the pending
   file's sha512 equals the manifest.
5. "Restart to update" (`installUpdate()`, the same call as the button). Windows: the exe in the
   same directory becomes `to_version`, the installer relaunches the app, there's still one
   uninstall entry and the app quits cleanly. Linux: the AppImage file is replaced in place (same
   path, executable, sha512 = manifest, no second AppImage left), the app relaunches from a new FUSE
   mount, the old mount is released, and the app runs its launch check and quits cleanly.
6. Starts the new version by hand and checks the version, the seeded data, What's New, then
   `Already up to date (latest: X.Y.Z)` in `main.log`, then the kill switch.

Evidence per job (artifact `evidence-*`, 30 days): `summary.md` (also the job summary), app and
updater logs, `seed.json`, assertion output, What's New screenshots, and on Windows the
Application Error/WER events.

On Ubuntu 24.04 the job first probes a plain launch under the default AppArmor restriction on
unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`) and records the
result as INFO. If the app doesn't start, it relaxes the restriction for the rest of the run, as on
distributions without it. Ubuntu 22.04 has no such restriction.

Known behaviour these runs record as INFO, not failures:
- **Ubuntu 24.04 default AppArmor**: an AppImage can't ship a setuid `chrome-sandbox`, and the
  restriction blocks the namespace sandbox (see [#89](https://github.com/tunwinlat/muskeg-hub/issues/89)
  and "Linux sandbox check" below). Releases before the #89 fix have `Exec=AppRun --no-sandbox %U` in
  the desktop entry. Launched without flags, 1.0.1's AppRun (older electron-builder) has no probe and
  Electron 39 aborts with `The SUID sandbox helper binary was found, but is not configured
  correctly`. From the fix on, the desktop entry is `Exec=AppRun %U`; the stock AppRun adds
  `--no-sandbox` on this host and the app opens a dialog instead of starting, so the plain-launch
  probe records "does NOT launch". The update jobs relax the restriction, so they don't cover this.
  electron-updater relaunches the updated AppImage **without arguments**, through the AppRun, which
  probes again on every start; an environment opt-in (`ELECTRON_DISABLE_SANDBOX`) is passed on to the
  relaunch as well.
- **Old AppImage mount after an update**: the relaunched app inherits an open file descriptor into
  the old version's FUSE mount. The old mount and its runtime process (and the replaced file's disk
  space) stay until the new version quits. The job requires that no AppImage mount is left once
  the app has quit.

### Windows Native Codex installed-app check

The Windows job in `release.yml` installs the generated NSIS x64 installer into a path
containing spaces. It starts the installed app with a fresh local workspace and profile,
and asks the embedded server to validate a synthetic Native Codex connection. A pass reports
`Not signed in to ChatGPT. Sign in again to use Codex.`, after the real bundled app-server
initializes and answers `account/read`. The check leaves the profile signed out.

After review and a branch push, dispatch the existing Release workflow with
`gh workflow run release.yml --ref <branch>`. This dry run builds and verifies the installer
without publishing. Check **Verify Native Codex from the installed Windows app** and the
`windows-codex-runtime` evidence artifact.

For a manual repeat, use PowerShell 7 and Node.js 22+ on a clean Windows x64 VM or throwaway
Windows user account. Verify the installer hash first, then run:

```powershell
./scripts/release/verify/windows-codex-runtime.ps1 -Installer .\Muskeg-Hub-x64.exe -EvidenceDir .\codex-smoke
```

Use `-Expected unavailable` with the published v1.0.3 installer on a separate clean VM or
account to reproduce its missing-runtime error. The script performs a registered per-user
install, so use separate clean Windows environments for the baseline and candidate.

### Windows installed broker QA

The test-only Windows x64 build passes `-IncludeSyntheticBroker` to compile the broker with
the Visual Studio x64 C++ tools and Windows SDK. The QA package stages it at `resources/native-agent/muskeg-native-broker.exe`. The application
leaves provider admission closed. The normal Windows installer excludes the fixture.

Push the integrated revision to `test/windows-installed-broker` to start the test-only
workflow. Once GitHub registers the workflow on the default branch, it also accepts
`gh workflow run windows-broker-qa.yml --ref <branch>`. It runs on a disposable
Windows Server 2025 x64 runner. The workflow first verifies the signed-out installed Codex
path, then checks the installed broker under a newly created standard user. The test compares
the installed broker SHA-256 with the unpacked build before and after the test. It grants
the standard user and AppContainer read/execute on the protected fixture path and probes
write and replacement rights under the standard user. It holds independent process handles
across cancellation, abrupt broker termination, input EOF, malformed input, and the partial
command timeout. Expect eight
`PASS` lines in `broker.out.log`, plus an elevated-caller refusal in `broker-elevated.log`. Check the exact revision, run attempt, installer hash and
broker hashes in the evidence artifact. A failed check should block acceptance of that build.
The installer artifact is for testing. This workflow has no publication step.

### Stock-host launch check

`scripts/release/verify/linux-stock-host.sh` ([#129](https://github.com/tunwinlat/muskeg-hub/issues/129))
launches an AppImage the way a user on Ubuntu 24.04, Kali, Fedora, Arch or Debian 13 does: FUSE 3
only, no `libfuse.so.2`, no `APPIMAGE_EXTRACT_AND_RUN`. The other launch jobs install `libfuse2` (the
update jobs, for the previous release's legacy runtime), so before this check 1.0.1 and 1.0.2 passed
every gate and still failed on a stock host. `linux-stock-host-setup.sh` prepares the runner (installs
`fuse3`, purges `libfuse2`/`libfuse2t64`, fails if `libfuse.so.2` is still in `ldconfig -p`). The
launch script then asserts, and records every row even after a failure:

- the host has no `libfuse.so.2` and has `fusermount3` and `/dev/fuse`;
- the first 256 KiB of the AppImage (the runtime) has no `libfuse.so.2` string;
- the app's output has no `dlopen(): error loading libfuse.so.2` / "AppImages require FUSE";
- the app's main process runs from a `/tmp/.mount_*` mount of a `fuse*` filesystem;
- it is still running 20 s later.

It runs in two places: the `Stock-host launch` step of `linux-sandbox.yml` (the AppImage built from the
branch, on pull requests that touch the build, the desktop entry or these scripts) and the
`linux-stock-host` job of `release-verify.yml` (the published `to_version` AppImage, also with
`platforms=linux-stock-host` to run only that job). Run it by hand against a published release with
`gh workflow run release-verify.yml -R tunwinlat/muskeg-hub -f from_tag=v1.0.1 -f to_version=X.Y.Z -f platforms=linux-stock-host`.
A release built with the legacy runtime (1.0.2 and earlier) fails it by design.

### Linux sandbox check

`.github/workflows/linux-sandbox.yml` ([#89](https://github.com/tunwinlat/muskeg-hub/issues/89))
builds the AppImage from the branch on ubuntu-24.04 and runs
`scripts/release/verify/linux-sandbox.sh` on it. It needs no published release, so it runs on pull
requests that touch the desktop entry, the sandbox preflight, the README or the script, and on
demand (`gh workflow run linux-sandbox.yml --ref <branch>`, once the file is on the default branch).
It asserts:

- the extracted `.desktop` `Exec` line has no `--no-sandbox`;
- under the default restriction (`kernel.apparmor_restrict_unprivileged_userns=1`) a plain launch
  shows the "cannot use its security sandbox" dialog and does not carry on silently; with the
  Quit-only test hook (`MUSKEG_TEST_SANDBOX_DIALOG=quit`) it exits with code 1 and says why on stderr;
- the opt-ins start the app without a dialog: `ELECTRON_DISABLE_SANDBOX=1` (through AppRun, and with
  the binary started directly, where Electron honours it before any JS) and the saved "always" marker;
- an extracted AppImage run through its `AppRun` (no `APPIMAGE` set, the libfuse2 workaround) is asked
  the same way: the preflight runs for every packaged Linux build, not only a mounted AppImage;
- a launch without AppRun and without the flag aborts with Chromium's SUID-sandbox FATAL before any
  JS runs (recorded; there is nothing for the app to do on that path);
- the AppArmor profile in the README (the first code block after its `apparmor-profile:` comment) is
  loaded for the AppImage's path and the plain launch then runs sandboxed with no flag and no dialog;
- with the restriction off, a plain launch is sandboxed and an explicit `--no-sandbox` is the user's
  choice (no dialog).

"Sandboxed" means Chromium's helper processes run in a user namespace other than the main process's
(a zygote that isn't `--no-zygote`) and none carries `--no-sandbox`. Renderers are ignored: a window
created with `sandbox: false` (the browser toolbar) always gets `--no-sandbox`
for its own renderer. The main window and the Crafty window are created with `sandbox: true`.

Measured on ubuntu-24.04 with the default restriction: `unshare -Ur true` fails
(`write failed /proc/self/uid_map: Operation not permitted`; `unshare -U true` succeeds), so the stock
AppRun adds `--no-sandbox`. Chromium's namespace sandbox can't start there without a profile.

### After publishing a release (real repository)

Once the release is published and Latest, run the Windows and Linux checks against the previous
release. For v1.0.5 use:

```bash
gh workflow run release-verify.yml -R tunwinlat/muskeg-hub -f from_tag=v1.0.4 -f to_version=1.0.5 -f platforms=all
gh run watch -R tunwinlat/muskeg-hub "$(gh run list -R tunwinlat/muskeg-hub -w release-verify.yml -L 1 --json databaseId --jq '.[0].databaseId')"
```

With `platforms=all`, expect a green preflight and four green Windows and Linux update jobs.
Review the stock-host AppImage launch job separately. For a later Mac-enabled release, dispatch
a separate `platforms=macos` run against Latest and check both native fresh-install jobs. Follow
section 10 for failures that affect users.

Once a later release is published and Latest, check that a direct jump is available. For example,
if 1.0.3 is Latest and 1.0.2 remains a stable published release:

```bash
gh workflow run release-verify.yml -R tunwinlat/muskeg-hub \
  -f from_tag=v1.0.1 -f to_version=1.0.3 -f require_jump=true -f preflight_only=true
```

A green preflight confirms the release pair. For the actual updater check, dispatch the same
request with `preflight_only=false` and review the four update jobs. The Windows Server GUI job
covers the installer UI. Use the manual Windows 10 and 11 procedure below for SmartScreen.

### Before a release: rehearsal in a throwaway repository

Installed apps update only from the feed baked into them, so a rehearsal needs candidates built
for a throwaway repository. The app reads the feed anonymously, so the repository must be **public
while the verification runs**. Make it private again, or delete it, when the round is over. Give
it the description "TEST ONLY, do not install".

1. Create the repository, then push the candidates. For each version, use a separate worktree of
   the ref to test:
   ```bash
   gh repo create <owner>/<throwaway> --private --description "TEST ONLY, do not install"
   # previous release, feed retargeted (keeps its existing release note)
   git worktree add --detach /path/to/cand-old v1.0.1
   cp -r scripts/release/verify /path/to/cand-old/scripts/release/   # if the old ref lacks it
   bun /path/to/cand-old/scripts/release/verify/prepare-candidate.ts 1.0.1 <owner>/<throwaway> --ref-label v1.0.1
   # new candidate(s) from the ref under test (writes X.Y.Z.md from next.md, marked TEST ONLY)
   git worktree add --detach /path/to/cand-new <ref>
   bun /path/to/cand-new/scripts/release/verify/prepare-candidate.ts 1.0.2 <owner>/<throwaway> --ref-label "<ref> <sha>"
   ```
   Commit each tree and push it to its own branch of the throwaway repository (the oldest one to
   `main`, together with `release-verify.yml` and `scripts/release/verify/`, so both workflows
   can be dispatched). `prepare-candidate.ts` refuses `tunwinlat/muskeg-hub`, retargets the
   feed (`electron-builder.yml`, `EXPECTED_FEED`), bumps the 14 package.json files and `bun.lock`.
2. Build each candidate with a release dry run (no environment, publishes nothing):
   `gh workflow run release.yml -R <owner>/<throwaway> --ref <branch>`.
   A dry run at version 1.0.5 or 1.0.6 tests the six-asset Windows and Linux release path. A dry run at
   another version also produces ad hoc Mac packages. Use those builds for Windows and Linux
   updater rehearsal, and follow section 8 for a separate signed Mac rehearsal.
3. Publish each candidate from its dry-run artifacts, oldest first:
   ```bash
   gh run download <run-id> -R <owner>/<throwaway> -n release-assets -n release-notes -D cand-X.Y.Z
   gh release create vX.Y.Z -R <owner>/<throwaway> --target <branch> --title "Muskeg Hub X.Y.Z" \
     --notes-file cand-X.Y.Z/release-notes/release-notes.md cand-X.Y.Z/release-assets/*
   ```
4. Make the repository public, then run `release-verify.yml` in it for each path. Set Latest
   first with `gh release edit vX.Y.Z --latest` and check
   `curl -sI https://github.com/<owner>/<throwaway>/releases/latest`, which can lag by up to about
   2 minutes. Then make it private again.
5. To rerun against a new ref (for example an integration branch), add candidates with higher
   versions (1.0.4, 1.0.5, ...) and repeat steps 2–4. Installed apps never downgrade, and versions
   are released once.

### Owner's manual check: GUI install on Windows 10 and Windows 11

Once per release cycle, on one Windows 10 (22H2) and one Windows 11 (23H2 or later) desktop, using
a Windows user account (or VM snapshot) without Muskeg Hub and without `%USERPROFILE%\.craft-agent`:

1. **Download like a user.** In Edge, download `Muskeg-Hub-x64.exe` of the previous release from
   the Releases page, so the file carries the Mark of the Web, and `SHA256SUMS`. In PowerShell,
   `Get-FileHash .\Muskeg-Hub-x64.exe` should equal the `SHA256SUMS` line.
2. **Install by double-click.** Expected: SmartScreen "Windows protected your PC" (unknown
   publisher, unsigned build). "More info" → "Run anyway". **No UAC prompt** (per-user install).
   A short progress window, then Muskeg Hub starts by itself. Record a screenshot of the SmartScreen
   dialog and the Windows version (`winver`).
3. **Check the install.** `%LOCALAPPDATA%\Programs\muskeg-hub\Muskeg Hub.exe` exists, there's a
   "Muskeg Hub" Start menu entry, and Settings → Apps → Installed apps lists Muskeg Hub with the
   previous version, once. Settings → About in the app shows the previous version.
4. **Create data.** Choose "Setup later" (or connect a provider), create a workspace and a named
   session (add a session note), change a setting (for example the color theme), open What's New
   (shows the previous version's note).
5. **Update.** Once the new release is published and Latest, wait about 10 seconds after launch, or
   use Settings → About → Check for updates. Expected: the new version downloads, then
   "Restart to update". Click it. Expected: **no SmartScreen or UAC prompt**, and the app restarts
   by itself within about a minute.
6. **Check the result.** Settings → About shows the new version. What's New has the unseen dot and
   shows the new version's note. The workspace, the session and its note, and the setting are
   unchanged. Settings → Apps lists one Muskeg Hub entry with the new version. Settings → About →
   Check for updates says up to date.
7. **Uninstall** (optional, at the end). Settings → Apps → Muskeg Hub → Uninstall removes
   `%LOCALAPPDATA%\Programs\muskeg-hub` and `%APPDATA%\Muskeg Hub`. `%USERPROFILE%\.craft-agent`
   (workspaces and sessions) stays.

Report the Windows edition and build, pass or fail per step, and screenshots of anything unexpected,
on the release's tracking issue.
