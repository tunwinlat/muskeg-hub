# Weekly Codex updater

Scheduled verification is off by default. Setting the repository variable `CODEX_UPDATER_SCHEDULE=true` enables upgrade checks Mondays at 15:37 UTC. The manual workflow defaults to a read-only dry run. Pull requests touching relevant dependencies or updater files run read-only verification regardless of the schedule setting. A PR that changes the Codex pin must carry the exact shared-manifest edit and scoped Bun lock refresh. Other files, such as release notes, can accompany that bump.

Discovery requires the [official npm latest tag](https://registry.npmjs.org/@openai%2Fcodex/latest) and the [OpenAI Codex latest stable release](https://github.com/openai/codex/releases/latest) to name the same exact version. An equal or newer committed pin is a no-op. The updater checks the wrapper and six platform aliases against npm metadata, streams their tarballs through SHA-512 verification, and requires Bun to produce a lockfile that changes only the Codex workspace pin and seven package resolutions.

The compatibility gate installs into an ephemeral checkout with install scripts disabled. The Linux runtime version and real app-server sandbox controls must pass. The Codex client, native agent and queue tests exercise protocol handling, permissions and steering with local fixtures. The test subprocess has a fresh home, loopback-only networking, a read-only checkout and private process and temporary-file isolation. These checks cover Linux runtime behavior and metadata and integrity for the other platform distributions. Platform-specific runtime testing and provider sign-in stay outside this gate.

For a hosted PR upgrading to the reviewed `0.180.0` pin, verification uses the independently qualified KVM-only offline guest harness at `ef2118219b69b25a1124021b77437c5620ba4149`, in a separate checkout without persisted credentials. The harness receives the exact checked-out PR merge SHA, stages tracked files and frozen dependencies, and requires the real offline suite and all credential controls with no skips. It uses the pinned bundled Linux Bubblewrap in the guest; the VM replaces the usual outer host Bubblewrap wrapper. The PR job uses Ubuntu 24.04 for this qualified runner configuration. The harness commit must remain reachable in the canonical repository; checkout, identity, isolation, receipt or input failures fail the check. Other pins and local invocations keep the existing compatibility path. Scheduled and manual discovery and publication gates are unchanged.

## Review and publication

The verify job can upload a seven-day `codex-candidate` artifact with the base SHA, exact version and generated lockfile. For a manual handoff, use a disposable checkout at that SHA, review the lock changes, apply the corresponding exact pin to `packages/shared/package.json`, and open a draft through the usual review process. Run the verifier in that checkout to reproduce the handoff.

```sh
node --test scripts/codex-updater/updater.test.mjs
node scripts/codex-updater/verify.mjs dry-run /path/to/candidate-output
```

Use Bun 1.3.10 to match CI. Local compatibility checks require passwordless sudo for the transient network namespace and Bubblewrap sandbox. The discovery command changes the two dependency files in its disposable checkout. For a PR snapshot, run `node scripts/codex-updater/verify.mjs pull-request /path/to/unused <base-sha>`.

Run local candidate compatibility checks only on a credential-free disposable runner or VM: the sandbox mounts the host root read-only.

The canonical repository currently reports read-only default workflow permissions and Actions PR creation enabled. The repository itself is a GitHub fork. Publication matches the exact repository and default branch. With the maintenance owner's approval, setting `CODEX_UPDATER_PUBLISH=true` permits draft publication using the existing job-scoped `GITHUB_TOKEN`; scheduled publication also requires `CODEX_UPDATER_SCHEDULE=true` and a successful eligible verification. A manual publish additionally requires the `publish` input. This needs no new secret or repository permission grant under the observed settings. With the publication variable unset, review any artifact and open the draft manually. GitHub may require a maintainer to approve PR workflow runs triggered by the automation token. [GitHub token workflow rules](https://docs.github.com/en/actions/concepts/security/github_token)

The isolated publisher checks the current default branch SHA, release agreement, manifest scope and exact lockfile bytes before constructing a commit through the Git API. It consumes the artifact as data and uses trusted default-branch scripts. An open PR already touching Codex blocks a second draft. Exact branch history includes closed PRs, and an orphan automation branch is reused only if its tree and parent match the validated candidate. A moved default branch is a no-op if it already includes the upgrade. If the branch moved for other reasons, rerun verification against its current head.

If GitHub rejects draft creation, inspect the run and review the existing automation branch and effective repository rules. A verified rerun can resume that exact branch. Disable scheduled publication by clearing the opt-in variable. Version mismatches, unexpected dependency changes and compatibility failures stop the workflow before draft creation. The updater opens drafts for review and leaves merge and release to maintainers.
