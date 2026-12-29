# AGENTS.md

Guidance for coding agents (and humans) working in this repository. Read this first, then the
package-level files listed under [Pointers](#pointers).

## Public repo: no private deployment details

**This repo is public. Never mention the maintainer's private deployment — hostnames, machine
names, IPs, Tailnet names, usernames, home paths, service names — in code, tests, docs, commit
messages, PR titles or PR descriptions.** Use generic placeholders instead: `example.ts.net`,
`localhost` / `127.0.0.1`, `/path/to/...`, `~/.local/state/craft-agents-server`, `my-workspace`.
Test fixtures, log excerpts and repro commands copied from a real machine must be rewritten with
placeholders before they are committed. Generic RFC 1918 / documentation addresses
(`192.168.1.1`, `10.0.0.1`) are fine in tests and UI placeholders.

## Repo layout

Bun workspaces (`packages/*`, `apps/*`), TypeScript throughout.

| Path | What it is |
|------|------------|
| `apps/electron` | Desktop app (main, preload, React renderer). `resources/` holds assets bundled with the app. |
| `apps/webui` | Browser UI served by the headless server (Vite). |
| `apps/cli` | Terminal client for the headless server; also runs `--validate-server` in CI. |
| `apps/viewer` | Web viewer for uploaded/shared session transcripts. |
| `packages/core` | `@craft-agent/core`: shared type layer (sessions, messages, agent events). Dependency-light. |
| `packages/shared` | `@craft-agent/shared`: business logic — agent backends, permissions, sources, credentials, config, sessions, i18n. |
| `packages/ui` | `@craft-agent/ui`: shared React components (chat display, session viewer, markdown). |
| `packages/server-core` | Reusable headless server: WebSocket RPC transport, origin checks, RPC handlers, session management. |
| `packages/server` | Standalone headless server entry point (Bun runtime) and token generation. |
| `packages/pi-agent-server` | Out-of-process Pi agent server, JSONL over stdio. |
| `packages/session-mcp-server` | MCP server exposing session-scoped tools to Codex over stdio. |
| `packages/session-tools-core` | Shared session-tool implementations and API-source auth (Claude and Pi). |
| `packages/messaging-gateway` | Messaging gateway (Telegram, WhatsApp, Lark adapters), pairing and bindings. |
| `packages/messaging-whatsapp-worker` | WhatsApp worker subprocess (Baileys-based). |

## Toolchain

- **Bun** — CI pins `1.3.10` (`.github/workflows/validate.yml`); use that or newer. Node.js 18+ is
  needed for some tooling.
- Install: `bun install --frozen-lockfile`. Don't edit `bun.lock` by hand; commit lockfile changes
  only when you intentionally change dependencies.
- `bunfig.toml` uses the hoisted linker and preloads
  `packages/shared/src/unified-network-interceptor.ts` for every `bun` run, including tests.
- Root scripts are defined in `package.json`; run them with `bun run <script>` from the repo root.

## Common commands

| Task | Command |
|------|---------|
| Typecheck (shared, fast) | `bun run typecheck` |
| Typecheck (all packages) | `bun run typecheck:all` |
| Typecheck one app | `bun run typecheck:electron`, `bun run webui:typecheck`, `bun run viewer:typecheck` |
| Lint | `bun run lint` (or `lint:electron`, `lint:shared`, `lint:ui`) |
| i18n checks | `bun run lint:i18n:parity`, `lint:i18n:sorted`, `lint:i18n:coverage` |
| All tests | `bun run test` (runs `bun test` plus each `*.isolated.ts` file separately) |
| One test file | `bun test path/to/file.test.ts` (from the repo root) |
| Shared package tests | `bun run test:shared:all` |
| Doc-tool smoke tests | `bun run test:doc-tools` (Python) |
| Local validation | `bun run validate:dev` |
| What CI runs | `bun run validate:ci` |
| Every test file, one process each (also run by CI) | `bash scripts/ci/run-tests.sh` |
| Electron build / dev | `bun run electron:build`, `bun run electron:dev` |
| Web UI build / dev | `bun run webui:build`, `bun run webui:dev` |
| Headless server | `bun run server:dev`, `bun run server:build` |
| Pi subprocess build | `bun run server:build:subprocess` |

CI runs every test file in its own process via `scripts/ci/run-tests.sh`, so a new `*.test.ts(x)` or
`*.isolated.ts` file is picked up without editing the workflow. Files that already fail on `main` are
listed with a reason in `scripts/ci/known-failing-tests.txt` (tracking issue #88); don't add to it to get
a new failure past CI, and remove an entry when you fix its file (the runner fails if a listed file passes).
Run it locally with a scrubbed environment, because inherited `CRAFT_*` variables change results.

`*.isolated.ts` tests (mostly ones using `mock.module`) must run in their own process so their
mocks don't leak into other files; `bun run test` handles that. Run them individually with `bun test path/to/file.isolated.ts`.

## Testing expectations

- For Windows Native Codex packaging changes, run the installed NSIS account-status smoke in the Release dry run. See [Windows Native Codex installed-app check](docs/releasing.md#windows-native-codex-installed-app-check).
- For macOS packaging changes, run the Release dry run on both native architectures. The Mac signing environment is for authorized release tags. Keep the runtime update gate closed until the signed upgrade rehearsal passes. See [Protected Mac distribution setup](docs/releasing.md#protected-mac-distribution-setup).
- Behavior changes ship with new or updated tests next to the code (`__tests__/` or `*.test.ts`).
- Before committing: run the affected test files and `bun run typecheck` (use
  `bun run typecheck:all` when you touch `core`, `server-core`, `server` or exported types).
- Security-sensitive areas need **failure-path tests** (the bypass or bad input is refused), not
  just happy paths:
  - Protected reads / permission modes: `packages/shared/src/agent/core/protected-*.ts`,
    `pre-tool-use.ts`, `packages/shared/src/agent/mode-manager.ts`.
  - Origin and forwarded-header checks: `packages/server-core/src/transport/`.
  - Outbound fetch / SSRF and media download hardening: `packages/shared/src/media/`,
    `packages/pi-agent-server/src/tools/web-fetch.ts`.
  - Server token and secrets handling: `packages/server/src/index.ts`,
    `packages/server-core/src/bootstrap/`, `packages/shared/src/config/server-secrets.ts`.
- Tests must not depend on the developer's machine: build fixtures in a temp dir
  (`mkdtempSync(join(tmpdir(), ...))`) and keep paths generic.
- Never log, print or commit real tokens, credentials or `.env` contents.

## Delegation reports

The parent session's durable queue batches consecutive team reports into one turn. Each report
keeps its own transcript card and ID. Model dispatch and retries rebuild the input from those
cards and check each source's privacy again.

A delegated lead whose member report reaches the wake limit stays available for manual
continuation when it was waiting on that work. The report cap remains in force; Stop still ends
the assignment, and a new turn clears the manual-wait state. Before completion cleanup yields,
atomically persist the parent-owned child membership snapshot in its protected session sidecar;
match held reports against it so unrelated reports cannot claim the wait. The sidecar is excluded
from file RPCs and exports. A compact-only turn preserves the held reports and wait.

Check the delegation recovery profile fence before Electron loads profile-writing
modules, including thin-client startup. Embedded Electron reserves its RPC port
before starting session services and rejects requests until initialization completes.
Standalone recovery finishes replay before binding its port.

## Queued prompts

Turn completion updates unread state in memory before replay. Unread metadata writes must not
hold queued prompts back. Replay keeps each admitted card's identity and persists the queue
transition before provider dispatch. Stop persists cancellation while the backend drains, and
its watchdog belongs to the stopped turn.

## Linked project coordination

Keep legacy project link messaging independent of coordination runs. A run binds an approved brief to each explicitly named direct peer and checks the current edge generation. Before invoking an isolated reply adapter, persist the budget debit and claim together. Recover uncertain claims for manual review. Never feed a run brief into the ordinary orchestrator turn as an automatic fallback. Scope task and contract views to the authorized project and recheck sharing grants on reads.

An isolated provider attempt also binds the peer's explicitly selected model and saved credential revision. The runtime instance is part of the binding until credentials have a durable revision, so queued provider work needs fresh approval after restart. Keep the production transport disabled until the actual runtime, endpoint, model, and retention behavior are qualified.

Bind manual reply approval to the run, replying peer, hub and current directional grants. Persist the reply and its request ID in one update. Recheck the actor and direct link before accepting either a submission or a retry. Only the hub confirms manual completion after all required replies.

Coordination approvals bind the resolved backend connection and model as well as the session's
selection and permission mode. Resolve the same effective backend after session metadata reloads;
changing inherited connection defaults must invalidate prior approvals.

The busy orchestrator composer queues sends by default when the server advertises explicit
delivery. Send now uses Native Codex's current turn identity and can fall back to the durable queue.
If Codex might have consumed the input, retain its card with a delivery warning and skip replay.
Clients without delivery capabilities retain their existing mid-stream behavior.

## Image preview refusals

Bounded preview RPCs refuse formats or headers they cannot safely bound before decoding. Preserve coded refusals across transports, and do not automatically retry them as raw inline files. Explicit full-file actions and existing direct-render formats are separate.

## Branch file publication

Branches copy referenced attachment and generated preview files before publication. Pending branch
folders are inaccessible through file RPCs to every client; workspace-local pending markers retain
that denial across a restart or a failed rollback. Recover markers at startup and before registering
an existing workspace, not during every file read. Preserve these guards when changing branch creation
or file access. Missing legacy references remain missing, linked source files are refused, and media
indexes and partial files are never copied. Branch sources must be published in the target workspace;
check the requester's access again immediately before publication. Search and directory listing must
recheck pending and newly published private folders after asynchronous enumeration. Preview references
follow the renderer's Markdown parser, including nested and tilde-fenced blocks.

## Git probes and Pi shell cancellation

App-owned read-only Git probes disable optional locks; mutating Git operations retain normal locking. Pi's pinned shell backend sends SIGTERM to its own Unix Bash process group on abort or timeout, then SIGKILL after one second only while the spawned leader is observed alive. The liveness check and signal are not atomic. A leader observed to have exited is not signalled by group ID, reducing reuse risk but potentially leaving background descendants running. Cancellation bounds output draining even if a descendant keeps writing. Processes that detach into a new group are also outside this cleanup. Windows and third-party Claude and Codex cancellation retain their own behavior. Never remove an existing Git lock automatically.

## Renderer layouts

- Same-ID queue-state changes must update the rendered user-message badge.

- Pi model refresh uses the existing connection refresh RPC and the connection-change event.
  The tier editor requests choices for the saved connection and keeps its current selections
  when those choices refresh. Setup without a saved connection uses the bundled provider list.

- Stale reconnect recovery prioritizes visible chats and retires a missing target only after the
  opt-in server absence check confirms it in the attached workspace using a distinct persisted,
  pre-reconnect public witness; legacy nulls and missing witnesses stay retryable.
- Compact Web UI orchestrator chat (below 64rem) uses the project header as its top bar.
  Keep workspace switching, project actions, notes, and completed team activity reachable
  from Project details, and surface work that needs attention directly above the transcript.
  The compact composer should keep attach, permission mode, and send or stop available as a draft grows.
- The project Map follows the orchestrator through layout changes until the user navigates the
  canvas. Fit uses the measured scrollport and can zoom below the manual minimum.
- Opening the project Map refreshes session metadata for the project without fetching transcripts.
  Preserve live updates received while the list is in flight, and honor fresh Private redaction
  before applying the snapshot.
- In an orchestration project, Team Activity follows the normal Map cards, including visible
  workers and the per-project idle-worker expansion. Keep earlier sessions available in Sessions.

- Native provider Settings captures the active workspace attachment for every setup action and connection save. Validate the witness against the selected physical socket before sending. Rotate it before workspace switches and on each handshake, including same-URL reconnections. Keep these requests out of reconnect queues and discard replies for retired attachments.

- Native provider setup uses the attached workspace host's advertised runtime capabilities;
  absent capabilities do not enable managed installation, and external installations remain untouched.
  Never display raw host operation failure reasons or assume host support from the client platform.

- Reconnect recovery refreshes transcripts for visible split chats and loaded running chats.
  Changed idle transcripts outside the visible panels are evicted and fetched when opened.
  Redacted watchdog metadata revokes Private access locally only, after checking the request's
  PIN, workspace and reconnect generations.
- During transcript loading, preserve user queue transitions received after the request began;
  unchanged user messages take their queue state from the returned snapshot. A queued row
  removed during the request must not return from an older queued snapshot, including in
  direct visible refresh; retain an already processed snapshot row.
- A restored chat can start before its session owner is known. Retry an incomplete load when
  the owner arrives or the transport reconnects. Keep the panel bound to the selected workspace
  and established owner so metadata removal and workspace changes do not refetch the old chat.

## Session publication

Publish a new session in the runtime map before emitting its ID-only `session_created` event.
Observers fetch finalized metadata after that event; the creating RPC client receives it in the
response. Only an explicit zero message count can mark a new transcript loaded; an absent count
means unknown and is fetched on selection, including for ordinary new sessions. Do not emit connection updates for an unpublished branch during preflight.

## Pointers

- [`packages/core/CLAUDE.md`](packages/core/CLAUDE.md): type-layer rules.
- [`packages/shared/CLAUDE.md`](packages/shared/CLAUDE.md): hard rules for config paths, credentials,
  permission modes, i18n and API-source auth. Read it before changing `packages/shared`.
- [`packages/shared/src/agent/backend/codex/README.md`](packages/shared/src/agent/backend/codex/README.md):
  native Codex backend, permission-mode sandboxing and its trade-offs.
- [`apps/electron/resources/AGENTS.md`](apps/electron/resources/AGENTS.md): what the bundled
  resources folder contains, what syncs to `~/.craft-agent/`, and release-notes rules (add entries
  to `release-notes/next.md`; never create versioned release-note files in feature commits).
- `apps/electron/resources/docs/` and similar synced folders are **shipped app content** read by the
  in-app agent at runtime, not repo conventions. Edit them only when changing that product content.
- [`CONTRIBUTING.md`](CONTRIBUTING.md): setup, branch naming, PR template.
- [`docs/pi-sdk-updater.md`](docs/pi-sdk-updater.md): weekly Pi SDK checks, candidate handoff and draft PR publication.
- [`docs/codex-updater.md`](docs/codex-updater.md) covers weekly Codex verification, candidate handoff and draft PR publication.

## Branding

This repo is **Muskeg Hub**, a fork of Craft Agents. [`TRADEMARK.md`](TRADEMARK.md) is Muskeg Hub's
own policy: "Muskeg Hub" and its logos and icons are trademarks of **PoCo Technologies Canada Ltd.** The code is
Apache-2.0, which grants no trademark rights. The fork has already:

- dropped "Craft" from its name,
- replaced the Craft logos and icons,
- taken its own bundle identifier, and
- dropped `craft.do` references unless they connect to official Craft services.

**Ownership rule.** The trademarks and the copyright in the fork's own changes belong to
**PoCo Technologies Canada Ltd.** (Coquitlam, British Columbia, Canada; https://pocotech.ca). Use that
full name in copyright, trademark-owner and author fields. The short form "PoCo Technologies" is
fine only after the full name is defined in the same document. Trademark and conduct questions go
to compliance@pocotech.ca, general contact to info@pocotech.ca. Don't describe the fork's marks as
belonging to Craft Docs Ltd., and don't claim rights in "Craft" or "Craft Agents".

### Renamed

| Item | Muskeg Hub value |
|------|------------------|
| Product name | **Muskeg Hub**: two words, title case. Use "Muskeg" alone only where space is tight. The agent also calls itself Muskeg Hub. |
| Bundle ID, Windows AppUserModelID | `ca.pocotech.muskeg-hub` (`ca.pocotech.muskeg_hub` where an ID can't contain hyphens) |
| Linux executable and desktop entry | `muskeg-hub`, `muskeg-hub.desktop` |
| Deep links | `muskeghub://`, the only scheme registered with the OS. `craftagents://` belongs to upstream Craft Agents: never register it. Links that reach the app internally are still parsed as a legacy alias, and the app releases a `craftagents` registration left by 1.0.0/1.0.1. Generate `muskeghub://` links only. |
| CLI | `muskeg-cli`. `craft-cli` stays as an alias. |
| In-session config CLI | `muskeg-hub` (labels, sources, skills, automations). `craft-agent` stays as a forwarding alias (`apps/electron/resources/bin/`). `muskeg-hub` is never auto-allowed: no `^muskeg-hub` allow patterns in `default.json`, `getCraftAgentReadOnlyBashPatterns` or the sync script, and `shouldCompileBashPattern` refuses any pattern that matches a `muskeg-hub …` command, because the bare name is also the desktop launcher. |
| Environment variables | Every `CRAFT_*` variable can also be set as `MUSKEG_*`. If both are set, `CRAFT_*` wins and a warning is logged. Code keeps reading `CRAFT_*`. |
| Logos and icons | SVG sources in `apps/electron/resources/brand/`. Regenerate every derived icon with `apps/electron/resources/generate-icons.sh`. |
| "Crafty" (experimental browser helper) | Shown to users as **Muskie**. Code identifiers keep `crafty`. |
| Help, website and issue links | https://github.com/tunwinlat/muskeg-hub |
| Auto-update | On for the Windows installer and the Linux AppImage. They check the fork's GitHub Releases (`publish` in `electron-builder.yml`) after launch and every 6 hours, and "Check for updates automatically" is on by default. Off for macOS, other Linux packages, unpacked builds and the Web UI. `MUSKEG_DISABLE_UPDATES=1` is the kill switch. See `apps/electron/src/main/auto-update.ts` and [`docs/releasing.md`](docs/releasing.md). |
| MCP and OAuth identifiers | Fallback OAuth `client_id` `muskeg-hub` for new authorizations. A stored credential keeps the client id it was authorized with, including `craft-agent`. MCP client names `muskeg-hub`, `muskeg-hub-validator`, `muskeg-hub-session`. |
| Codex identifiers | `clientInfo` `muskeg_hub`. Bridge server `muskeg` (`mcp__muskeg__*`), `MUSKEG_MCP_SECRET` (the bridge also accepts `CRAFT_MCP_SECRET`), handshake field `muskeg_mcp_auth`, socket folder prefix `muskeg-mcp-`. Sandbox profiles `muskeg-explore` and `muskeg-workspace`. |
| Workspace plugin manifest | New workspaces get `muskeg-workspace-<slug>`. An existing `craft-workspace-*` manifest is never rewritten. |
| Credentials file | `credentials.enc` uses the `MUSKEG1` magic and the `muskeg-hub-v3` key label. A `CRAFT01` file (`craft-agent-v2` / `-v1` keys) is migrated on first start, with a backup. See [`docs/releasing.md`](docs/releasing.md). |
| Web UI session signing label | `muskeg-hub/webui-session-jwt/v1` |

### Kept as Craft on purpose

- **Attribution and legal text.** This covers `LICENSE`, the upstream attribution block in `NOTICE` (Apache §4(d) requires it verbatim), the non-affiliation disclaimer (one in the README, one in `TRADEMARK.md`), the "community fork of Craft Agents" line and the upstream copyright line in the README License section. Keep each to one mention per document. These are factual statements, and the license requires them. `TRADEMARK.md` is the fork's own policy and is not upstream text.
- **Official Craft services.** Craft docs MCP and source integrations, Craft OAuth and `craft.do` APIs keep their names, because they name the real Craft product.
- **Publishing and sharing.** Pages publishing, share links, `apps/viewer` and their endpoints still default to upstream's service. Both are off until the user opts in, and the consent dialog names the upstream host (#71). Self-hosters override the endpoints with `CRAFT_SESSION_SHARE_URL` / `CRAFT_PAGES_SHARE_API_URL`.
- **Upstream services the fork still uses.** For example, the upstream docs at `thecraftagents.com/docs`. Sign-in doesn't use upstream's OAuth relay: providers redirect to the desktop app's loopback callback or to the Web UI's own `/api/oauth/callback`.
- **Internal names.** These include the `@craft-agent/*` package scopes, file and component names, code identifiers (for example `CraftCodexMcpServer`, `getCraftMcpBridgePath`) and `CRAFT_*` in code. Also kept are the `~/.craft-agent` data folder, log paths, `craft-*` browser-storage keys, the `craft.rules` file name, the `craft-codex-` temp prefix, the `craft_call_tool` dispatcher that old Codex threads may still call, and test fixtures. For example, `CraftAgentsLogo.tsx` keeps its name but renders the Muskeg Hub mark. Renaming internal names would break existing user data and cause conflicts on every upstream merge, and users never see them.
- **Legacy values the code still reads.** The old names in the [Renamed](#renamed) table stay in code as read-only fallbacks (`CRAFT01` magic and `craft-agent-v2`/`-v1` key labels, a stored `craft-agent` OAuth client id, `CRAFT_MCP_SECRET`, `craft-workspace-*` manifests). Don't remove them, and don't write them for new data.
- **History.** Past release notes and changelogs stay as written.

Any other user-visible or platform-identifying "Craft" is a miss. Rebrand it.

### Wording

- Replace "Craft Agents" with "Muskeg Hub". Where "Craft" means this app, write "Muskeg Hub" or "the app". The possessive is "Muskeg Hub's".
- Don't translate or inflect "Muskeg Hub" or "Muskie" in locale files. Keep the names as written in every language.
- Don't call the app official, and don't imply that Craft Docs Ltd. or the upstream project endorses it.
- Keep exactly one non-affiliation disclaimer per document: one in the README and one in `TRADEMARK.md`. Other documents link to `TRADEMARK.md` instead of repeating it.

### Upstream merges

1. Keep internal names exactly as upstream has them. Don't rename identifiers in merged code.
2. When upstream changes an icon or logo, keep the fork's version and rerun `generate-icons.sh` if a new size or format is needed.
3. Re-check every new user-visible string and asset for "Craft". That includes UI copy, all i18n locale files, menus, dialogs, notifications, system prompts and the shipped docs in `apps/electron/resources/docs/`.
4. Leave new environment variables as `CRAFT_*` in code. The `MUSKEG_*` form works automatically.
5. **Protocol and wire identifiers are the exception to rule 1.** A new identifier that another program, a server or stored user data sees (an MCP or OAuth client name or id, a Codex `clientInfo` or server name, a sandbox profile, a file magic or key label, a signing label) must not contain `craft`: rename it to the Muskeg Hub form and keep reading the old value, with a migration where stored data used it. Internal code names stay as upstream has them.
6. Run the leftover-Craft check and review every hit against the lists above:

   ```bash
   git grep -nI -E "Craft Agents?|craft\.do|Crafty|craftagents://" -- . \
     ':!LICENSE' ':!NOTICE' ':!TRADEMARK.md' ':!apps/electron/resources/release-notes/[0-9]*'
   git grep -nI -E "craft-explore|craft-workspace\b|mcp__craft__|craft_agents|'craft-agent'|CRAFT01|craft-agent-v[12]|webui-session-jwt"
   git diff --name-only --diff-filter=AM ORIG_HEAD HEAD -- '*.png' '*.svg' '*.ico' '*.icns' '*.car'
   ```

## Git and PR conventions

- Conventional commits: `feat:`, `fix:`, `chore:`, `docs:`, `test:`, `refactor:`.
- Branch names: `feature/...`, `fix/...`, `refactor/...`, `docs/...`.
- This is a fork. `origin` is the fork; `upstream` is `craft-ai-agents/craft-agents-oss`. Keep
  changes easy to rebase on upstream: small focused commits, no unrelated reformatting.
- Keep `LICENSE` untouched and the upstream block in `NOTICE` intact. Edit `TRADEMARK.md` only to change the fork's own policy.
- PR descriptions: what changed, why, and how it was tested (commands and results).
- Re-read the [public repo rule](#public-repo-no-private-deployment-details) before writing commit
  messages and PR text.
