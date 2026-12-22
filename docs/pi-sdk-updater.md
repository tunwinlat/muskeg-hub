# Weekly Pi SDK updater

The Pi SDK updater runs on Tuesdays at 15:23 UTC. A manual dispatch defaults to the same read-only checks. The native pull-request job uses read-only repository permissions and verifies the committed SDK pins, independent of npm tag rollouts. The workflow runs on GitHub-hosted Linux with Bun 1.3.10, matching Validate and Release.

The updater reads the official npm registry's `latest` tags for the three direct Pi SDK packages. All three tags must identify the same stable version. It validates exact internal Pi dependencies, SHA-512 integrity and engine compatibility against Node 22.19.0 and CI Bun. If the candidate is newer, it verifies the npm tarball bytes and checks that every registered Pi patch applies unchanged. It moves each patch registration and its file to the new version together, preserving the file bytes in both manual handoff and optional publication.

The `pi-agent-core` tool-call recovery patch and the `pi-coding-agent` shell cancellation patch are required on both 1.9.0 and 1.11.0. From 1.11.0 onward, the `pi-ai` provider auth patch is required as well. Missing, stale or relocated Pi patch registrations block verification. The install uses a scratch Git snapshot, a Bun-generated lock and a frozen install with lifecycle scripts disabled. It checks the installed SDK versions and runtime markers for each registered patch, runs the dependency-resolution check and typecheck, builds the Pi subprocess with its portability guard, and exercises the bundled JSONL protocol, SDK steering, retries, tool-call recovery, shell cancellation and default model selection.

## Read the run summary

- **Current** means the latest aligned release is already pinned or the existing pin is ahead of npm. The scheduled run needs no follow-up.
- **Blocked on patch** identifies the patch and upstream version. Review the full log, update the patch by hand for the newer package, then repeat the frozen install and compatibility checks. The run withholds a candidate artifact. If latest tags disagree or metadata is incompatible, the job fails with details. Retry after npm tags align or review the SDK/runtime change.
- **Candidate passed** means the run provides the `pi-sdk-candidate` artifact. It contains a patch for manual review and the structured candidate data used by the optional publication job. Review the lock and patch changes before creating a PR.

## Open a draft manually

Check existing open PRs, including manual dependency upgrades, before opening a draft. Start from the run's base commit in a clean worktree. If main advanced, rerun against the latest main before applying the artifact.

```sh
git apply --check /path/to/pi-sdk.patch
git apply --index /path/to/pi-sdk.patch
git diff --cached --check
git diff --cached --stat
```

Review the staged diff. It should contain exact SDK pin updates, the generated Bun lock, and the versioned patches with unchanged bytes. Commit and open a draft PR after review. Require the normal PR checks before merge.

## Optional Actions draft publication

The canonical repository currently uses read-only Actions defaults and disables Actions PR creation. Under that policy, use the manual handoff. The updater requires no PAT, release secret or change to repository settings for this path.

Where the repository owner has separately approved Actions PR creation, the owner can opt in with repository variable `PI_SDK_UPDATER_PUBLISH=true`. Manual runs also require the `publish` checkbox. The scheduled run uses the repository opt-in. The token must be allowed to create PRs by the effective organization and repository Actions settings. This workflow cannot enable those settings. Review [GitHub's token permissions and workflow approval rules](https://docs.github.com/en/actions/concepts/security/github_token).

The separate publication job uses the built-in `GITHUB_TOKEN`, with contents and pull-request write permissions only. It runs on the canonical default branch, serializes publication, reads the candidate as data, checks the base and lock, and reconstructs the allowed manifest and patch edits from the trusted checkout. It skips when open PR titles, branches or changed files indicate a potential Pi upgrade. It creates a new versioned branch and never overwrites an existing one. If PR creation is rejected after branch creation, review the branch and use it to open a manual draft. A maintainer with write access must approve PR workflow runs from the PR page if GitHub requests approval. Merge remains a maintainer action.

## Reproduce locally

Use a clean committed Git checkout, Bun 1.3.10 on Linux, Git and tar. Choose a scratch directory with disk space for a fresh workspace install. The verifier uses `HEAD` for its scratch snapshot, so commit your test changes locally before testing them.

```sh
export TMPDIR=/path/to/writable/scratch
bun test ./scripts/pi-updater/verify.test.mjs ./scripts/pi-updater/publish.test.mjs
bun scripts/pi-updater/verify.mjs dry-run "$TMPDIR/pi-candidate"
bun scripts/pi-updater/verify.mjs pull-request
```

The final command verifies the committed pins. The tool-call recovery test reads the expected version from the Pi agent workspace manifest, checks the root registration for that version and verifies the installed recovery hook. The candidate run executes the entire test file. The verifier prints the scratch checkout path when it runs install and build checks. Standalone runs make no repository writes and need no GitHub or provider credentials.
