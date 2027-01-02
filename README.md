# Muskeg Hub

![Muskeg Hub: two black spruce in front of a low sun, above a bog pool](docs/images/muskeg-hub-header.png)

[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-4baaaa.svg)](CODE_OF_CONDUCT.md)

Muskeg Hub is a community fork of [Craft Agents](https://github.com/craft-ai-agents/craft-agents-oss), licensed under Apache 2.0. It is an open source agent desktop app, headless server, Web UI and CLI. It tracks upstream and adds a native Codex provider, image and video generation, agent teams, private session lists and a set of security fixes.

"Muskeg Hub" and its logos are trademarks of PoCo Technologies Canada Ltd. (see [TRADEMARK.md](TRADEMARK.md)). "Craft" and "Craft Agents" are trademarks of their respective owner. Muskeg Hub claims no rights in them and is not affiliated with or endorsed by them. For the original app, releases and support, use the [upstream project](https://github.com/craft-ai-agents/craft-agents-oss).

The name comes from muskeg, the northern Canadian peatland of black spruce, moss and open water. A few internal names still carry the upstream name, such as the `~/.craft-agent` data folder and the `CRAFT_*` environment variables (`MUSKEG_*` works as an alias). See [Names kept from upstream](#names-kept-from-upstream).

The source version is 1.0.6. Muskeg Hub includes changes through Craft Agents 0.16.4 and uses its own version numbers. See the [1.0.6 release notes](apps/electron/resources/release-notes/1.0.6.md) for changes and [GitHub Releases](https://github.com/tunwinlat/muskeg-hub/releases) for published downloads.

![A chat session with the session list on the left and the conversation and tool activity on the right](docs/images/chat-session.png)

## Contents

- [What's different from upstream](#whats-different-from-upstream)
- [Getting started](#getting-started)
  - [Desktop installers and updates](#desktop-installers-and-updates)
  - [Desktop app (Electron)](#desktop-app-electron)
  - [Headless server](#headless-server)
  - [Web UI](#web-ui)
  - [CLI](#cli)
  - [Docker](#docker)
- [Fork features](#fork-features)
  - [Native Codex provider](#native-codex-provider)
- [Core features](#core-features)
  - [Pi models and idle sessions](#pi-models-and-idle-sessions)
- [Configuration](#configuration)
- [Architecture](#architecture)
- [Development](#development)
- [Syncing with upstream](#syncing-with-upstream)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

## What's different from upstream

The [1.0.6 release notes](apps/electron/resources/release-notes/1.0.6.md) cover changes since [v1.0.5](https://github.com/tunwinlat/muskeg-hub/releases/tag/v1.0.5).

To see the fork’s full history against upstream, run `git log --oneline --no-merges upstream/main..origin/main` after you [add the upstream remote](#syncing-with-upstream).

- **Linked projects.** Link orchestration projects in the same workspace, review briefs for directly linked peers, submit replies manually, and confirm completion from the hub after all required replies arrive.
- **Chat and queue recovery.** Reopen running or restored chats with their history and live updates, and recover missed Web UI updates after a reconnect or tab resume. Queued prompts advance in order, and **Stop** returns pending prompts to the composer. Tapping outside the logo menu dismisses it on touch WebKit.
- **Project Map.** Opening the Map refreshes assignments. The view keeps late-arriving assignments in frame until you navigate the canvas, and Team Activity follows the Map’s worker visibility.

| Change | Pull requests |
|--------|---------------|
| **Native Codex provider.** Runs OpenAI’s Codex agent on a supported Linux workspace host, with ChatGPT sign-in, in-session sub-agents, steering and plan usage | [#3](https://github.com/tunwinlat/muskeg-hub/pull/3), [#4](https://github.com/tunwinlat/muskeg-hub/pull/4) |
| **Codex permission modes.** Uses sandbox profiles with protected-path rules in Explore, Ask to Edit and Guarded. Execute runs unsandboxed | [#49](https://github.com/tunwinlat/muskeg-hub/pull/49), [#53](https://github.com/tunwinlat/muskeg-hub/pull/53), [#57](https://github.com/tunwinlat/muskeg-hub/pull/57) |
| **Pi backend.** Bundles Pi SDK 1.11.0, discovers models for supported connections, and retires eligible idle subprocesses | [#249](https://github.com/tunwinlat/muskeg-hub/pull/249), [#250](https://github.com/tunwinlat/muskeg-hub/pull/250), [#277](https://github.com/tunwinlat/muskeg-hub/pull/277) |
| **Image and video generation.** Generates media through any OpenAI-style or Venice-style media API, with a per-chat model picker and hardened downloads | [#5](https://github.com/tunwinlat/muskeg-hub/pull/5), [#58](https://github.com/tunwinlat/muskeg-hub/pull/58) |
| **Automation runs and Private lists.** Gives automation sessions their own sidebar list and adds a PIN-protected Private list that the server enforces | [#6](https://github.com/tunwinlat/muskeg-hub/pull/6), [#53](https://github.com/tunwinlat/muskeg-hub/pull/53), [#55](https://github.com/tunwinlat/muskeg-hub/pull/55) |
| **Agent teams.** Adds team profiles with a lead and members. A chief session routes work to teams, and delegated sessions report back | [#7](https://github.com/tunwinlat/muskeg-hub/pull/7), [#8](https://github.com/tunwinlat/muskeg-hub/pull/8), [#44](https://github.com/tunwinlat/muskeg-hub/pull/44), [#46](https://github.com/tunwinlat/muskeg-hub/pull/46), [#47](https://github.com/tunwinlat/muskeg-hub/pull/47), [#48](https://github.com/tunwinlat/muskeg-hub/pull/48), [#55](https://github.com/tunwinlat/muskeg-hub/pull/55) |
| **Server token kept out of agent environments.** Server secrets are read once and removed from the environment. They can be loaded from files or systemd credentials, and Web UI cookies are signed with a derived key | [#45](https://github.com/tunwinlat/muskeg-hub/pull/45) |
| **Web UI hardening.** Adds a WebSocket Origin check, per-client login rate limiting behind trusted proxies, request body caps and same-origin WebSocket builds for HTTPS proxies | [#55](https://github.com/tunwinlat/muskeg-hub/pull/55) |
| **Smaller changes.** Sessions open at their latest message, Claude plan usage is shown from rate-limit events, the phone layout has a sidebar drawer, and headless validation fails closed on tool errors | [#3](https://github.com/tunwinlat/muskeg-hub/pull/3), [#6](https://github.com/tunwinlat/muskeg-hub/pull/6) |

## Getting started

### Desktop installers and updates

The 1.0.6 desktop build targets Windows x64 and Linux x64. The published v1.0.5 release uses the same installer names. Check which versions are available in [GitHub Releases](https://github.com/tunwinlat/muskeg-hub/releases).

| Platform | Installer | Updates |
|---|---|---|
| Windows, x64 | `Muskeg-Hub-x64.exe`, per-user NSIS | In-app for NSIS installs |
| Linux, x64 | `Muskeg-Hub-x86_64.AppImage` | In-app when running from the mounted AppImage |

The Windows installer is unsigned, so SmartScreen or your organization's policy may require review or block launch. macOS distribution is deferred for v1.0.5 and v1.0.6. See [release verification](docs/releasing.md#9-verifying-a-release) for checksums and provenance.

**Before downloading for standalone Windows use:** the per-user app opens local workspaces without a remote server. Local Claude chat needs a configured connection and Git Bash. Pi text chat needs a configured Pi connection and can be set up without Git Bash. Pi shell tools need Bash on the workspace host's PATH, independently of Claude's configured Bash path.

**Windows direct providers in the 1.0.6 candidate.** For an available provider, open **Windows provider trust** and choose the executable you installed. Review the path and SHA-256 before selecting **Trust executable**. If the executable changes, review it again. You can use **Revoke approval** to withdraw trust.

In **New direct provider chat**, choose a saved connection and model. Direct chats use Execute mode without attached sources. The provider can access files under your Windows account and may retain its own logs. Only approve software you trust with that access. Private sessions have separate consent requirements.

A Windows desktop can attach to a supported Linux workspace host to use the providers and tools that host enables. Accounts, files and shell tools follow the attached host. See the [1.0.6 capability matrix](docs/design/1.0.6-platform-parity.md#what-106-ships).

> The one-line installers hosted on `thecraftagents.com` install the upstream Craft Agents app. This repo's `scripts/install-app.sh` and `scripts/install-app.ps1` download from Muskeg Hub's GitHub Releases. If your platform has no published installer, see the source build instructions below.

### Prerequisites

- [Bun](https://bun.sh/)
- Node.js 18 or later. Some tooling needs it, and so does the WhatsApp messaging worker.
- Git
- macOS, Linux or Windows. On Linux, the Native Codex sandbox uses bubblewrap.

```bash
git clone https://github.com/tunwinlat/muskeg-hub.git
cd muskeg-hub
bun install
```

**After pulling changes that bump a dependency's major version** (for example the zod 3 to 4 upgrade), do a clean install. `bun install` on an existing checkout does not remove nested `node_modules` left behind by the old dependency tree, and a stale nested copy can shadow the version in `bun.lock`. For example, a leftover `packages/session-tools-core/node_modules/zod` (Zod 3) made every Codex and Pi session fail at start with `z.toJSONSchema is not a function`.

```bash
bun run deps:check          # read-only: lists installed packages that differ from bun.lock
bun run deps:clean-install  # removes node_modules/, packages/*/node_modules and apps/*/node_modules, then bun install --frozen-lockfile
```

`bun install` runs `deps:check` as its postinstall step: a stale `zod` fails the install with the fix above, other drift is only a warning. Set `SKIP_DEP_RESOLUTION_CHECK=1` to skip it. On a server, restart the service after a clean install so the old module leaves memory (the server also logs `[server] session-tools-core needs Zod 4 ...` at boot when it detects this).

### Desktop app (Electron)

```bash
bun run electron:start   # build everything and launch the app
bun run electron:dev     # development mode with hot reload
```

To build an installer, run `bun run electron:dist:mac`, `electron:dist:win` or `electron:dist:linux`. The output lands under `apps/electron/`.

> **Updates.** The Windows installer and the Linux AppImage check this fork's GitHub Releases shortly after launch and every 6 hours, download a newer version in the background, and ask you to restart. macOS, other Linux packages, unpacked or dev builds, and the Web UI don't update themselves. To stop the automatic checks, turn off **Settings → App → About → Check for updates automatically**; **Check Now** still works. Set `MUSKEG_DISABLE_UPDATES=1` to turn off all update checks, including Check Now. The variable overrides the switch. Release process: [docs/releasing.md](docs/releasing.md).

> **Document tools need `uv`.** The built-in document tools (`markitdown`, `pdf-tool`, `docx-tool`, `xlsx-tool`, `pptx-tool`, `img-tool`, `doc-diff`, `ical-tool`) run Python through [uv](https://docs.astral.sh/uv/getting-started/installation/), which the installers don't include. Install `uv` and restart the app; on Linux and macOS, start it from a session that has `uv` on its `PATH`. The first run downloads Python 3.12 and the tools' packages, so it needs network access.

> **Linux AppImage.** Starting with 1.0.3, the static runtime runs on FUSE 3 hosts without `libfuse2` (for example Ubuntu 24.04 and later). AppImages from 1.0.2 and earlier need `libfuse2` or `APPIMAGE_EXTRACT_AND_RUN=1`: see [Older AppImages need libfuse2](#older-appimages-need-libfuse2). With in-app updates enabled, an older AppImage can update to a newer published AppImage. If the older AppImage needs FUSE 2 to start, install `libfuse2` first. It runs with Chromium's sandbox on. On Ubuntu 23.10 and later (including 24.04), AppArmor blocks the user namespaces the sandbox needs until you allow the app. See [Linux AppImage and the Chromium sandbox](#linux-appimage-and-the-chromium-sandbox).

On first launch:

1. Add an [AI connection](#llm-connections), such as Anthropic, Google AI Studio or GitHub Copilot. For ChatGPT Codex (native), check [workspace host requirements](#native-codex-provider).
2. Create a workspace.
3. Optionally connect sources (MCP servers, REST APIs or local folders).
4. Start a session.

**Thin-client mode.** The desktop app can also connect to a [headless server](#headless-server) instead of running sessions locally. In this mode all session logic, tool calls and LLM calls run on the server:

```bash
MUSKEG_SERVER_URL=wss://example.ts.net:9100 MUSKEG_SERVER_TOKEN=<token> bun run electron:start
```

![The Settings window with the settings categories in a sidebar](docs/images/settings.png)

#### Older AppImages need libfuse2

AppImages from 1.0.2 and earlier fail on a fresh Linux host with `dlopen(): error loading libfuse.so.2` and "AppImages require FUSE to run." Their runtime loads the old FUSE 2 library, which current distributions no longer install by default (they ship FUSE 3). Install it once:

| Distribution | Command |
|---|---|
| Debian 12, Ubuntu 22.04 and earlier | `sudo apt install libfuse2` |
| Debian 13 and later, Kali, Ubuntu 24.04 and later | `sudo apt install libfuse2t64` |
| Fedora | `sudo dnf install fuse-libs` |
| Arch | `sudo pacman -S fuse2` |

Installing `libfuse2` next to FUSE 3 is safe. Don't remove `fuse3`: other programs use it. The first release built with the static runtime doesn't need the package.

If you can't install it, `APPIMAGE_EXTRACT_AND_RUN=1 ./Muskeg-Hub-x86_64.AppImage` starts the app without FUSE. It unpacks about 350 MB into `/tmp` on every launch, so it is slow to start and uses that much temporary space each time. Use it only as a stopgap.

#### Linux AppImage and the Chromium sandbox

The AppImage starts with Chromium's sandbox **on**. Its desktop entry has no `--no-sandbox`, so a page opened in the in-app browser pane can't act with your user's rights if the renderer is exploited. The sandbox needs unprivileged user namespaces, which some hosts don't allow. Ubuntu 23.10 and later (including 24.04) restrict them by default through AppArmor (`kernel.apparmor_restrict_unprivileged_userns=1`), and an AppImage can't ship the setuid helper that is the older alternative. Hosts without that restriction (Debian, Fedora, Arch, Ubuntu 22.04) need nothing.

On a host that blocks the sandbox, Muskeg Hub says so before it opens any window: **Quit** (the default), continue without the sandbox this time, or always continue. It also prints the reason to the terminal. Pick one of these:

**1. Allow the app with an AppArmor profile (recommended).** Save this as `/etc/apparmor.d/muskeg-hub`, replace `/path/to/Muskeg-Hub-x86_64.AppImage` with the AppImage's absolute path, and load it with `sudo apparmor_parser -r /etc/apparmor.d/muskeg-hub`. The profile is tied to that path, so update it if you move the file.

<!-- apparmor-profile: the Linux sandbox CI job extracts and tests the first code block after this line -->
```
abi <abi/4.0>,
include <tunables/global>

profile muskeg-hub /path/to/Muskeg-Hub-x86_64.AppImage flags=(unconfined) {
  userns,

  include if exists <local/muskeg-hub>
}
```

The profile lets whatever file sits at that path create user namespaces. Keep the AppImage in a folder only you can write to, not `/tmp` or a shared directory. A root-owned location such as `/opt` is stricter, but then in-app updates can't replace the file.

**2. Run without the sandbox (you accept the risk).** Set `ELECTRON_DISABLE_SANDBOX=1` in the environment that starts the app, for example `Exec=env ELECTRON_DISABLE_SANDBOX=1 /path/to/Muskeg-Hub-x86_64.AppImage %U` in a launcher. In-app updates keep it, because they restart the app with the same environment. Choosing **Always** in the dialog does the same through a marker file, `~/.config/Muskeg Hub/allow-no-sandbox`; delete the file to be asked again. Any value of `ELECTRON_DISABLE_SANDBOX` turns the sandbox off, including `0` or an empty one, and child processes the app starts inherit it. The marker lives in the app's user-data folder, which is `~/.config/Craft Agents` on installs from before the rebrand and moves with `XDG_CONFIG_HOME`; the app's log line prints its full path. A `--no-sandbox` flag on its own doesn't skip the dialog on a blocked host: the AppImage launcher adds that flag by itself there.

Not recommended: `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` lifts the restriction for every program on the machine.

### Headless server

The server runs sessions on a remote machine so they stay alive when no client is connected. The desktop app, the Web UI and the CLI all connect to it over a WebSocket.

```bash
# Generate a strong token
bun run packages/server/src/index.ts --generate-token

# Start the server, listening on 127.0.0.1:9100 by default
MUSKEG_SERVER_TOKEN=<token> bun run server:start
```

On startup the server prints `CRAFT_SERVER_URL=ws://127.0.0.1:9100` and `CRAFT_SERVER_TOKEN=<token>`. Set `MUSKEG_PRINT_SERVER_TOKEN=0` to stop it from printing the token, for example under a service manager that journals stdout.

The server rejects weak tokens and refuses to start without one. It also refuses to bind to a non-localhost address without TLS, because the token would cross the network in cleartext. Enable TLS, or pass `--allow-insecure-bind` if you accept that risk on a trusted network.

**TLS.** For development, create a self-signed certificate:

```bash
./scripts/generate-dev-cert.sh   # writes certs/cert.pem and certs/key.pem
MUSKEG_SERVER_TOKEN=<token> \
MUSKEG_RPC_HOST=0.0.0.0 \
MUSKEG_RPC_TLS_CERT=certs/cert.pem \
MUSKEG_RPC_TLS_KEY=certs/key.pem \
bun run server:start
```

In production, use a certificate from a trusted CA, or put the server behind a reverse proxy that terminates TLS. If you use a proxy, see [Web UI behind a reverse proxy](#web-ui-behind-a-reverse-proxy).

#### Keeping the token away from agents

Agents run shell commands, so anything in their environment can be printed by a prompt-injected page or file. The server reads `MUSKEG_SERVER_TOKEN`, `MUSKEG_WEBUI_PASSWORD` and `MUSKEG_WEBUI_SESSION_SECRET` (or their `CRAFT_*` forms) once at startup and removes them from its environment. It never passes them to agents, MCP servers or scripts. Web UI session cookies are signed with a key derived from the token (HKDF), never with the token itself.

A variable the OS put into the server's environment still remains in that process's original environment block. For a managed deployment, supply the secrets from files instead. Each secret can come from:

1. the variable itself, such as `MUSKEG_SERVER_TOKEN`,
2. a file named by `<NAME>_FILE`, such as `MUSKEG_SERVER_TOKEN_FILE=/run/secrets/server-token` (Docker secrets and similar), or
3. a systemd credential. Credential names always use the `CRAFT_*` form:

```ini
[Service]
LoadCredential=CRAFT_SERVER_TOKEN:/etc/muskeg-hub/server-token
LoadCredential=CRAFT_WEBUI_PASSWORD:/etc/muskeg-hub/webui-password
Environment=MUSKEG_PRINT_SERVER_TOKEN=0
```

Set a `MUSKEG_WEBUI_PASSWORD` that differs from the token, so a leaked login password is not also the RPC bearer token.

> **Upgrading from a build before [#45](https://github.com/tunwinlat/muskeg-hub/pull/45):** agents could read `CRAFT_SERVER_TOKEN` and `CRAFT_WEBUI_PASSWORD` from their environment. Rotate both after upgrading. Existing Web UI sessions end on upgrade, because cookies are now signed with a derived key, so you need to sign in again.

### Web UI

The server can serve a browser UI on its RPC port. `server:prod` builds the Pi subprocess and the Web UI, then starts the server with `CRAFT_WEBUI_DIR=apps/webui/dist`:

```bash
MUSKEG_SERVER_TOKEN=<token> MUSKEG_WEBUI_PASSWORD=<password> bun run server:prod
```

Open the printed `CRAFT_WEBUI_URL` in a browser and sign in with `MUSKEG_WEBUI_PASSWORD`. If no password is set, the login accepts the server token and the server logs a warning. To build the Web UI on its own, run `bun run webui:build`. For development with hot reload, run `bun run webui:dev`. See [`apps/webui/README.md`](apps/webui/README.md).

![The Web UI sign-in page](docs/images/webui-login.png)

#### Web UI behind a reverse proxy

**Same-origin builds.** If one public HTTPS origin serves both the page and its WebSocket, for example `https://example.ts.net`, build the Web UI with the following command:

```bash
VITE_CRAFT_WEBUI_SAME_ORIGIN=true bun run webui:build
```

The browser then connects to the page's own host and port, using `wss` under HTTPS. The proxy must forward WebSocket upgrades. Without this setting, the browser uses the URL from `/api/config`, which you can set with `MUSKEG_WEBUI_WS_URL`.

**Session cookie `Secure` flag.** By default the server decides per request: the cookie is `Secure` when the request arrived over HTTPS, judged from `X-Forwarded-Proto` or the TLS socket. That depends on the proxy forwarding the header correctly. When the public origin is HTTPS, set the flag explicitly so a missing or wrong header can't downgrade it:

```bash
MUSKEG_WEBUI_SECURE_COOKIE=true
```

Don't set it to `true` when the page is served over plain HTTP from a host other than localhost: browsers drop a `Secure` cookie there, so sign-in appears to succeed and then fails. A typical systemd drop-in for a server behind an HTTPS proxy (the paths and origin are examples):

```ini
# /etc/systemd/system/muskeg-hub.service.d/webui.conf
[Service]
Environment=CRAFT_WEBUI_SECURE_COOKIE=true
Environment=CRAFT_WEBUI_PUBLIC_URL=https://example.ts.net
Environment=CRAFT_WEBUI_TRUSTED_PROXIES=127.0.0.1
Environment=CRAFT_WEBUI_ALLOWED_ORIGINS=https://example.ts.net
```

At startup the server logs `CRAFT_WEBUI_URL=` with the address it actually bound (`MUSKEG_RPC_HOST`), for example `http://127.0.0.1:9100`. Behind a proxy that is the internal address, not the public origin.

**WebSocket Origin check.** A WebSocket that authenticates with the Web UI session cookie (no bearer token) must come from the page that serves the Web UI. The server compares the `Origin` header with the browser-facing host. That host is the first value of `X-Forwarded-Host`, otherwise `Forwarded: host=`, otherwise `Host`. If a scheme is known from `X-Forwarded-Proto` or the TLS socket, it must match too. A missing, `null` or different Origin is rejected with close code `4003`. This blocks cross-site WebSocket hijacking from sites that share the cookie, such as sibling subdomains or other ports on the same host. Bearer-token clients (desktop app, CLI) are not affected.

A proxy that preserves `Host` or sets `X-Forwarded-Host` needs no extra configuration. If the page is served from a different origin than its WebSocket endpoint, list the page's origin. This applies, for example, to a separate-origin build, a separate `MUSKEG_WEBUI_WS_URL` host, or the Vite dev server:

```bash
MUSKEG_WEBUI_ALLOWED_ORIGINS=https://example.ts.net,http://127.0.0.1:5175
```

Entries must be bare origins (`scheme://host[:port]`). Wildcards, paths and malformed values stop the server at startup with an `Invalid CRAFT_WEBUI_…` error. Under systemd that becomes a restart loop, so check `journalctl -u <service>` after you edit any `MUSKEG_WEBUI_*` or `CRAFT_WEBUI_*` variable.

**Login rate limiting.** `/api/auth` allows 5 attempts per client per minute and at most 30 failed password checks per minute across all clients. The client is identified by the TCP peer address. Behind a reverse proxy every request arrives from the proxy, so list the proxy as trusted:

```bash
MUSKEG_WEBUI_TRUSTED_PROXIES=127.0.0.1
```

The server honors `X-Forwarded-For` only when the peer is in this list. The client is then the right-most `X-Forwarded-For` entry that is not itself a trusted proxy. `X-Real-IP` is never used.

Entries are IPv4 or IPv6 addresses or CIDR blocks. List only your proxies. Ranges broader than `/8` for IPv4 or `/32` for IPv6 log a warning, and invalid entries stop the server at startup.

Other limits on the auth and HTTP endpoints:

- `/api/auth` accepts only `Content-Type: application/json`.
- Request bodies on the Web UI's HTTP endpoints are capped at 64 KiB.
- Uploads go over the WebSocket, not these endpoints.

### CLI

`muskeg-cli` is a terminal client for a running server. The older `craft-cli` command name still works as an alias. It is useful for scripting, CI and validating a server. The full reference is in [`docs/cli.md`](docs/cli.md).

```bash
bun run apps/cli/src/index.ts --help
# or put it on your PATH
cd apps/cli && bun link

export MUSKEG_SERVER_URL=ws://127.0.0.1:9100
export MUSKEG_SERVER_TOKEN=<token>
muskeg-cli ping
muskeg-cli sessions
muskeg-cli send <session-id> "What files are in the current directory?"

# Self-contained: start a temporary server, run one prompt, exit
ANTHROPIC_API_KEY=... muskeg-cli run "Summarize the README"

# Run the integration check (starts its own server if no --url is given)
muskeg-cli --validate-server
```

For a server with a self-signed certificate, pass `--tls-ca /path/to/ca.pem` or set `MUSKEG_TLS_CA`.

### Docker

[`Dockerfile.server`](Dockerfile.server) builds a server image that includes the Web UI. The image runs as a non-root user with `HOME=/home/craftagents`. It sets `CRAFT_RPC_HOST=0.0.0.0` and `CRAFT_WEBUI_DIR`.

> **Known issue:** `Dockerfile.server` comes from upstream and copies package manifests for `packages/craft-agents-commands`, `packages/craft-cli`, `apps/marketing` and `apps/docs-site`. Those directories are not in the open source tree, so the build fails at those `COPY` steps until they are removed.

```bash
docker buildx build -f Dockerfile.server -t muskeg-hub-server .

docker run -d -p 9100:9100 \
  --user "$(id -u):$(id -g)" \
  -e HOME=/home/craftagents \
  -e MUSKEG_SERVER_TOKEN_FILE=/run/secrets/server-token \
  -e MUSKEG_RPC_TLS_CERT=/certs/cert.pem \
  -e MUSKEG_RPC_TLS_KEY=/certs/key.pem \
  -v /path/to/server-token:/run/secrets/server-token:ro \
  -v /path/to/certs:/certs:ro \
  -v muskeg-hub-data:/home/craftagents/.craft-agent \
  muskeg-hub-server
```

## Fork features

### Native Codex provider

**ChatGPT Codex (native)** runs OpenAI’s Codex agent as a session backend with your ChatGPT plan. You can see its sub-agents in the transcript, steer a running turn, and view plan usage in the composer.

| Workspace host | Native Codex in 1.0.5 |
|---|---|
| Supported Linux | Runs sessions with a working Bubblewrap sandbox and unprivileged user namespaces on the host |
| macOS | Account status, sign-in, sign-out and model listing are available. Local turns are unavailable |
| Windows | Account status remains available. Local turns are unavailable |

Existing chats remain readable. Desktop and Web UI clients can run Native Codex sessions through a remote workspace on a supported Linux host. Choose **ChatGPT Plus** in desktop setup to connect a ChatGPT subscription through Pi’s Codex OAuth flow.

- **Sign in.** On a supported workspace host, add the connection in onboarding or AI settings and choose **Sign in with ChatGPT** to start device-code sign-in. Muskeg Hub stores the credential in its own Codex profile at `<config dir>/codex/auth.json`.
- **Model.** **Codex (account default)** uses your account’s default model.
- **Bundled binary.** The bundled Codex CLI is 0.180.0. Desktop packages and server builds use the matching platform binary from `@openai/codex`. The workspace host capability determines which operations are available.
- **Live sign-in changes.** Signing in or out applies to live sessions. A running turn stops with a notice, and the next message resumes the thread in a fresh Codex process.

Muskeg Hub's permission modes map onto Codex sandbox profiles:

| Mode | Codex profile | Behavior |
|------|---------------|----------|
| Explore | `muskeg-explore` | Can read everything except protected paths. Writes only to the session's plans and data folders and a private temp folder. No network. The sandbox is the gate, so there are no per-command prompts |
| Ask to Edit | `muskeg-workspace` | Can write to the working directory, plans, data and private temp folder, with network. Every command and patch goes to the app's approval prompt |
| Guarded | `muskeg-workspace` | Same sandbox as Ask to Edit. Commands go through Guarded's risk check instead of a prompt |
| Execute | `:danger-full-access` | No sandbox. Commands can read anything, including Muskeg Hub's own secrets |

Explore, Ask to Edit and Guarded deny access to Muskeg Hub’s credentials, the Codex profile, the Docker socket and user-runtime sockets. In Ask to Edit and Guarded, you can separately approve an escalated command with wider write access. Protected-path denies still apply. Explore refuses escalation. Execute runs unsandboxed.

The design and the known limits are documented in [`packages/shared/src/agent/backend/codex/README.md`](packages/shared/src/agent/backend/codex/README.md).

Muskeg Hub's session and source tools reach Codex through a built-in MCP server named `muskeg`, so Codex shows them as `mcp__muskeg__<tool>`. On supported hosts, older threads can resume with their original conversation: the profile names above are applied on resume, and Muskeg Hub adds a short note telling Codex that its earlier `mcp__craft__<tool>` calls are now `mcp__muskeg__<tool>`. A Codex MCP server you named `craft` yourself is treated as your own server.

| Variable | Effect |
|----------|--------|
| `MUSKEG_CODEX_DISABLE=1` | Turn Native Codex off |
| `MUSKEG_CODEX_HOME` | Absolute path to use as the Codex profile directory instead of `<config dir>/codex` |
| `MUSKEG_CODEX_BINARY` | Path to a different `codex` executable |
| `MUSKEG_CODEX_IDLE_MS` | Idle time before the Codex process shuts down (default 10 minutes) |

### Image and video generation

Agents can generate and edit images and generate videos through any provider that exposes an **OpenAI-style** API (`/images/generations`, `/images/edits`, `/videos`) or a **Venice-style** API.

![The Media models dialog in Settings → AI, listing image, image-edit and video models for a connection](docs/images/media-generation.png)

**Set it up.** Open **Settings → AI**, choose a connection's menu, then **Media models…**. In the dialog you can:

- pick the API style,
- override paths if needed,
- discover or add models for the `image`, `image-edit`, `text-to-video` and `image-to-video` roles, and
- mark the connection as the default media connection.

**Use it.**

- **Tools.** Agents get `list_media_models`, `generate_image`, `edit_image` and `generate_video`. `generate_video` does text-to-video or image-to-video.
- **Composer picker.** When any connection has media models, the composer shows a picker for choosing the model per role in this chat, or **Automatic**. A model chosen here always wins over the one the agent requests.
- **Ask prompt.** In Ask to Edit, every media call asks first, because it spends provider credits. The prompt shows the effective model, options and input image.
- **Output.** Files are saved in the session's data folder under `media/`.

**Safety.**

- Downloads use https to public addresses only. The exception is the connection's own origin, which may use http and private addresses. Link-local and cloud metadata addresses are always blocked.
- Each redirect is re-validated.
- The API key is never sent to download URLs.
- Sizes are capped at 50 MB for images and 512 MB for videos.
- The saved file type comes from the file's magic bytes.
- Input images must come from the session folder or the session's working directory.

### Agent teams

A team is one **lead** plus **members**. Each member is a profile with its own model, connection, thinking level, sources and skills.

![The Agent Teams settings page with a team's lead and members](docs/images/agent-teams.png)

**Configure teams.** Use **Settings → Agent Teams**, or write the files directly as `<workspace>/teams/<slug>/TEAM.md` plus `profiles/<id>.md`. Changes apply without a restart. The file format is documented in [`apps/electron/resources/docs/teams.md`](apps/electron/resources/docs/teams.md).

**Chief sessions.** In a workspace with teams, a session with no team selected is a chief. The chief treats a fitting team as the default for any non-trivial work and hands it over with `assign_team` and a self-contained brief. The chief must say why if it does the work itself. Valid reasons are quick work, no fitting team, the user naming who should do it, or continuing work already under way.

**Routing check.** Optionally, turn on **Settings → AI → Team routing**. Before each chief turn, the decision model then compares your message with your teams and adds an advisory reminder. Nothing is assigned automatically.

**Delegation.** Leads use `delegate_to_member`, and `handover_to_team` passes work to another team. A delegated session reports back to its parent, which can wake to handle the report. If a lead is waiting on a member's report that reaches the automatic wake limit, send the lead a message to continue with the held report. `check_delegations` shows progress and flags failed or stalled teams. A delegated session blocked on a permission prompt shows **Needs approval**.

**Permissions.** An Ask to Edit session asks before it starts a team in a looser mode (Guarded or Execute). The delegation tools are blocked in Explore.

### Automation runs and Private

- **Automation runs.** Sessions started by automations appear in their own **Automation runs** sidebar list instead of under All Sessions.
- **Private.** Private is a per-workspace sidebar list protected by a 6-digit PIN. Set it up in **Settings → Workspace → Private**. Move sessions in or out with **Move to Private** in the session menu. Private sessions are hidden from other lists, from search and from the agent's session listing.

The server enforces the PIN:

- Unlock is per window or browser tab and expires after 30 minutes of inactivity.
- Unlock is held in memory only, so a server restart locks Private again.
- Locked clients get redacted metadata.

**Standard Private on Windows.** For Native Codex, Muse Code or Antigravity, unlock Private in **Settings → Privacy** and review the warning for your connection and model. Choose a specific Codex model instead of Auto. Use **New Standard Private direct chat** to send a fresh prompt. Muskeg Hub does not carry over earlier chats. The provider can still use its profile, history, hooks and plugins, and may keep a copy of your prompt.

**Choosing a Private mode.** Open **Settings → Privacy** to choose a default for new Private chats. In Standard, unlock Private and review the provider’s access before acknowledging the warning. Strict requires a provider that meets the stronger isolation requirements. If none qualifies, new Strict chats stay unavailable. Saving a preference does not change existing chats.

**What the PIN protects.** The PIN controls who can open Private in Muskeg Hub. Session files remain on disk unencrypted. A provider running under your account may be able to read files outside the workspace, including other sessions. The provider may also keep its own history or logs. Moving a chat to Private does not remove copies the provider already holds.

**File access.** An agent in a regular session cannot use built-in file tools to read, list or edit private session files, even when a window has unlocked Private. Searches that could include private files may ask you to narrow the search to a public folder. Agents in private sessions can use file tools on other private sessions in the same workspace.

Shell commands run with the agent process's filesystem access. Muskeg Hub blocks direct references it recognizes in Explore, Ask to Edit and Guarded. A shell or script can compute paths at runtime, and Execute permits unsandboxed commands, so shell access can still reach private files. Native Codex uses shell commands for file reads and searches. Its sandbox blocks private folders in Explore, Ask to Edit and Guarded using the session list at the start of the turn. Treat Private as a visibility control for shared app use. Anyone with filesystem access can read the stored files, and copies outside the protected folders remain accessible.

## Core features

These features come from upstream and work the same in this fork:

- **Multi-session inbox** with workflow statuses, flags, labels and AI-generated titles.
- **Sources.** Connect MCP servers (remote, or local over stdio), REST APIs (Google, Slack, Microsoft and others) and local folders. Ask the agent to "add Linear as a source" and it finds the API or MCP server, sets up credentials and configures it.
- **Skills.** Reusable per-workspace agent instructions. Mention skills and sources with `@`, even mid-conversation.
- **Permission modes.** Explore (read-only), Ask to Edit (prompts before edits), Guarded (autonomous, with actions the decision model flags as risky asking first) and Execute (no prompts). Press **Shift+Tab** to cycle modes. Rules are configured per workspace and per source; see [`apps/electron/resources/docs/permissions.md`](apps/electron/resources/docs/permissions.md).
- **Automations.** Start agent sessions on label changes, status changes, tool use, session start or end, or a cron schedule. See [`apps/electron/resources/docs/automations.md`](apps/electron/resources/docs/automations.md).
- **Messaging gateway** for Telegram, WhatsApp and Lark.
- **Attachments, multi-file diffs, themes and deep links** (`muskeghub://`).

### LLM connections

| Connection | Auth | Backend |
|------------|------|---------|
| Anthropic | API key or Claude subscription | Claude Agent SDK |
| OpenRouter, Vercel AI Gateway, Ollama, custom Anthropic- or OpenAI-compatible endpoints | API key, or none for local models | Claude Agent SDK (custom base URL) |
| [ChatGPT Codex (native)](#native-codex-provider) | ChatGPT device sign-in | Native Codex app-server on supported Linux workspace hosts |
| ChatGPT Plus/Pro (Codex OAuth), OpenAI API key, Google AI Studio, GitHub Copilot | OAuth or API key | Pi SDK |

### Pi models and idle sessions

Muskeg Hub bundles Pi SDK 1.11.0 and automatically refreshes model availability for direct Anthropic and OpenAI API-key connections. In **Settings → AI**, choose **Refresh Models** from a saved Pi connection’s menu to refresh on demand. Saved tiers and the default model are preserved. If discovery fails, cached or bundled choices are available.

The workspace host retires eligible Pi subprocesses after 10 minutes idle. Each workspace host process retains up to eight in its eligible idle pool and offers retirement to the least recently used first when the pool fills. Active work and subprocesses that decline shutdown stay outside that limit. The next message starts a new subprocess after retirement and resumes the exact saved Pi conversation.

## Configuration

App state lives in `~/.craft-agent/` by default. Set `MUSKEG_CONFIG_DIR` to use another directory, for example to run a second instance.

> **Don't share a data folder with upstream.** Don't run the upstream Craft Agents desktop app and Muskeg Hub at the same time against the same `~/.craft-agent` folder. To run both, give Muskeg Hub its own folder with `MUSKEG_CONFIG_DIR`.

```
~/.craft-agent/
├── config.json              # Workspaces, LLM connections
├── credentials.enc          # Encrypted credentials (AES-256-GCM)
├── preferences.json
├── theme.json
├── codex/                   # Native Codex profile (this fork)
└── workspaces/{id}/
    ├── config.json          # Workspace settings, including the Private PIN hash
    ├── automations.json
    ├── teams/               # Agent teams (this fork)
    ├── sessions/
    ├── sources/
    ├── skills/
    └── statuses/
```

### Upgrade notes

Version 1.0.3 renames the remaining `craft` protocol identifiers (below) and changes two things on disk. Read [Upgrade notes and rollback](docs/releasing.md#upgrade-notes-and-rollback-credentials-file-web-ui-sessions) before upgrading a setup you care about.

> **Warning: upgrade the desktop app and the headless server together.** When they share a config folder, an older build cannot read the migrated `credentials.enc`, takes it for damaged and deletes it. Never start an older build against a folder that a newer build has already used.

- **Credentials file.** On first start `credentials.enc` is rewritten in a new format. Muskeg Hub first copies the old file next to it as `credentials.enc.legacy-craft-v2.bak` (mode `0600`). To roll back, stop every Muskeg Hub process and copy the backup over `credentials.enc`. Credentials you add after the upgrade are lost on rollback.
- **Web UI sign-out.** Everyone is signed out of the Web UI once and signs in again.
- **MCP sign-ins.** Existing MCP OAuth connections keep the client ID they were authorized with, so they refresh without signing in again. New ones use `muskeg-hub`.

### Names kept from upstream

Muskeg Hub keeps some upstream names so that existing setups keep working and upstream changes merge cleanly:

- **Data folder.** App state stays in `~/.craft-agent/`, and the desktop app keeps using an existing `Craft Agents` app-data folder if it finds one. Nothing is moved or copied.
- **Environment variables.** Every `CRAFT_*` variable still works. See [Environment variable names](#environment-variable-names).
- **CLI and links.** `craft-cli` still works as an alias for `muskeg-cli`. `craftagents://` links inside the app (for example in old sessions) still work, but the app no longer registers `craftagents://` with the OS, so it no longer takes over links meant for upstream Craft Agents. Use `muskeghub://` for links from other apps.
- **Internal identifiers.** Package scopes (`@craft-agent/*`), log folders, source file names, the `craft-*` browser-storage keys, `craft.rules` and the Craft docs source integration are unchanged.

**Renamed.** The identifiers that other programs see were renamed, with a migration or a fallback where old data uses them:

| Identifier | Now | Before | Existing setups |
|------------|-----|--------|-----------------|
| MCP OAuth fallback `client_id` (servers without dynamic registration) | `muskeg-hub` | `craft-agent` | Existing connections keep the client ID they were authorized with. New ones use `muskeg-hub`. |
| MCP handshake name | `muskeg-hub` (title "Muskeg Hub"), `muskeg-hub-validator`, `muskeg-hub-session` | `craft-agent`, `craft-agent-validator`, `craft-agent-session` | Nothing to do |
| Codex `clientInfo` (Codex's `originator` header and User-Agent) | `muskeg_hub` | `craft_agents` | Nothing to do |
| Codex MCP bridge | `muskeg` (`mcp__muskeg__*`), `MUSKEG_MCP_SECRET`, `muskeg-mcp-` socket folder | `craft` (`mcp__craft__*`), `CRAFT_MCP_SECRET` | The bridge still accepts `CRAFT_MCP_SECRET`. Nothing stored names it |
| Codex sandbox profiles | `muskeg-explore`, `muskeg-workspace` | `craft-explore`, `craft-workspace` | Old threads resume under the new names |
| New workspace plugin manifest name | `muskeg-workspace-<slug>` | `craft-workspace-<slug>` | Existing manifests are left as they are and keep working |
| `credentials.enc` | `MUSKEG1` magic, `muskeg-hub-v3` key label | `CRAFT01` magic, `craft-agent-v2` / `-v1` | Migrated on first start, see [Upgrade notes](#upgrade-notes) |
| Web UI session signing label | `muskeg-hub/webui-session-jwt/v1` | `craft-agent/webui-session-jwt/v1` | Everyone signs in again once |

### Environment variable names

Every `CRAFT_*` variable can also be set as `MUSKEG_*`, for example `MUSKEG_SERVER_TOKEN` for `CRAFT_SERVER_TOKEN`. This README uses the `MUSKEG_*` names. `MUSKEG_*` is used when the `CRAFT_*` form is not set; if both are set, `CRAFT_*` wins and a warning is logged. Setups that set only `CRAFT_*` behave exactly as before.

A few places still use the `CRAFT_*` form:

- systemd `LoadCredential=` names, such as `LoadCredential=CRAFT_SERVER_TOKEN:/path/to/token`
- build-time Web UI variables, such as `VITE_CRAFT_WEBUI_SAME_ORIGIN`
- the server's startup output and error messages

### Environment variables

**Server**

| Variable | Default | Description |
|----------|---------|-------------|
| `MUSKEG_SERVER_TOKEN` | required | Bearer token for clients. You can also supply it as `MUSKEG_SERVER_TOKEN_FILE` or a systemd credential |
| `MUSKEG_PRINT_SERVER_TOKEN` | print | Set to `0` to stop printing the token at startup |
| `MUSKEG_RPC_HOST` | `127.0.0.1` | Bind address |
| `MUSKEG_RPC_PORT` | `9100` | Bind port, shared by the RPC WebSocket and the Web UI |
| `MUSKEG_RPC_TLS_CERT` / `MUSKEG_RPC_TLS_KEY` | — | PEM certificate and key. Setting both enables `wss://` |
| `MUSKEG_RPC_TLS_CA` | — | PEM CA chain |
| `MUSKEG_CONFIG_DIR` | `~/.craft-agent` | App state directory |
| `MUSKEG_DEBUG` | off | Set to `1` or `true` for debug logging |
| `MUSKEG_HEALTH_PORT` | off | Port for an HTTP health endpoint |
| `MUSKEG_DISABLE_MESSAGING` | off | Set to `1` or `true` to skip messaging init, for example for a test server that shares a config dir with a live app |

**Web UI**

| Variable | Default | Description |
|----------|---------|-------------|
| `MUSKEG_WEBUI_DIR` | — | Built Web UI assets (`apps/webui/dist`). Setting it enables the Web UI |
| `MUSKEG_WEBUI_PASSWORD` | the token | Login password. You can also supply it as `MUSKEG_WEBUI_PASSWORD_FILE` or a systemd credential |
| `MUSKEG_WEBUI_SESSION_SECRET` | derived from the token | Key for signing session cookies. You can also supply it as a `_FILE` or a systemd credential |
| `MUSKEG_WEBUI_SECURE_COOKIE` | automatic | `true` or `false` override for the cookie's `Secure` flag. Unset, the server infers it per request from `X-Forwarded-Proto` or the TLS socket. Set `true` explicitly behind an HTTPS proxy |
| `MUSKEG_WEBUI_WS_URL` | — | Browser-facing `ws://` or `wss://` URL returned by `/api/config` |
| `MUSKEG_WEBUI_ALLOWED_ORIGINS` | own origin only | Extra origins allowed to open cookie-authenticated WebSockets |
| `MUSKEG_WEBUI_PUBLIC_URL` | — | The Web UI's public origin, `https://host[:port]` (`http` only on localhost). Source sign-in from the Web UI redirects to `<origin>/api/oauth/callback`; register that URI in each OAuth app. Origin only: a Web UI under a path prefix isn't supported. Unset: Web UI source sign-in is refused |
| `MUSKEG_WEBUI_TRUSTED_PROXIES` | none | Proxy IPs or CIDRs whose `X-Forwarded-For` identifies the client for rate limiting |
| `VITE_CRAFT_WEBUI_SAME_ORIGIN` | unset | Build-time. Set to `true` when the page and WebSocket share one origin |

**Clients**

| Variable | Description |
|----------|-------------|
| `MUSKEG_SERVER_URL` / `MUSKEG_SERVER_TOKEN` | Server to connect to, for the desktop app in thin-client mode and for the CLI |
| `MUSKEG_TLS_CA` | CA certificate the CLI uses for self-signed `wss://` servers |
| `LLM_API_KEY`, `LLM_PROVIDER`, `LLM_MODEL`, `LLM_BASE_URL` | Defaults for `muskeg-cli run` |

The Native Codex variables are listed under [Native Codex provider](#native-codex-provider).

### OAuth credentials

Slack and Microsoft OAuth client IDs are baked into builds from a `.env` file (see [`.env.example`](.env.example)). Google sources use your own OAuth client, configured in the source's `config.json` (`googleOAuthClientId`, `googleOAuthClientSecret`). A Microsoft source can bring its own app registration (`microsoftOAuthClientId`, `microsoftTenantId`).

Providers redirect straight back to Muskeg Hub; nothing goes through a third-party relay. Register these redirect URIs in your OAuth apps:

| Provider | Desktop app | Web UI |
|---|---|---|
| Google | A **Desktop app** client needs nothing: sign-in uses `http://127.0.0.1:{port}/callback`, and Google accepts any loopback port. (A **Web application** client needs `http://127.0.0.1:6477/callback`, which works only while port 6477 is free.) | A **Web application** client with `https://<your-host>/api/oauth/callback` |
| Microsoft | `http://localhost/callback` under **Mobile and desktop applications** (Entra ignores the port) | Also `https://<your-host>/api/oauth/callback` on the same platform |
| Generic OAuth (`api.oauth` in `config.json`) | `http://localhost:6477/callback` | `https://<your-host>/api/oauth/callback` |
| MCP and OAuth discovery | Nothing: the redirect URI is sent in dynamic client registration | Nothing |
| Slack | Not available without a Slack app; see below | `https://<your-host>/api/oauth/callback` |

`{port}` is the first free port from 6477. `https://<your-host>` is the Web UI's public origin, set on the server with `CRAFT_WEBUI_PUBLIC_URL` (alias `MUSKEG_WEBUI_PUBLIC_URL`). It must be `https`, except `http://localhost` for local development. Without it, Web UI sign-in is refused with a message naming the URI to register.

Release builds have no Slack app, so Slack sign-in is unavailable there: connect Slack with a token from your own Slack app instead (the agent sets it up). Dev builds and self-hosted servers with `SLACK_OAUTH_CLIENT_ID`/`SECRET` sign in through the Web UI callback above; desktop Slack sign-in also needs `SLACK_OAUTH_RELAY_URL` (see [`.env.example`](.env.example)), because Slack requires HTTPS redirect URIs.

Step-by-step guides are in the upstream docs: [Google](https://thecraftagents.com/docs) and [Microsoft](https://thecraftagents.com/docs/source-guides/microsoft-oauth-setup). Their redirect URIs are upstream's; use the ones above.

## Architecture

```
apps/
├── cli/                        # Terminal client (muskeg-cli)
├── electron/                   # Desktop app: main, preload, React renderer
├── viewer/                     # Web viewer for shared session transcripts
└── webui/                      # Browser UI served by the headless server
packages/
├── core/                       # Shared types
├── messaging-gateway/          # Telegram, WhatsApp and Lark gateway
├── messaging-whatsapp-worker/  # WhatsApp worker subprocess (Node)
├── pi-agent-server/            # Pi agent subprocess (JSONL over stdio)
├── server/                     # Standalone headless server entry point
├── server-core/                # RPC transport, handlers, sessions, Web UI server, teams runtime
├── session-mcp-server/         # Per-session MCP server for session tools
├── session-tools-core/         # Session tools (media, teams, pages, ...)
├── shared/                     # Agent backends (Claude, Pi, Native Codex), config, credentials, media, sources
└── ui/                         # Shared React components
```

Tech stack: Bun, Electron and React, shadcn/ui with Tailwind CSS v4, esbuild and Vite, the Claude Agent SDK, the Pi SDK and the OpenAI Codex app-server.

## Development

```bash
bun run electron:dev         # desktop app with hot reload
bun run server:dev           # headless server with debug logging
bun run server:dev:webui     # server plus a freshly built Web UI
bun run webui:dev            # Web UI dev server (Vite, port 5175)

bun run typecheck:all
bun run test
bun run lint
bun run validate:dev         # type checks, shared tests, document tool smoke tests
```

The desktop app writes logs to `~/Library/Logs/@craft-agent/electron/main.log` on macOS, `%APPDATA%\@craft-agent\electron\logs\main.log` on Windows and `~/.config/@craft-agent/electron/logs/main.log` on Linux. To launch a packaged build with verbose logging, pass `-- --debug`.

## Syncing with upstream

This fork merges upstream regularly. To bring in upstream changes:

```bash
# One-time setup
git remote add upstream https://github.com/craft-ai-agents/craft-agents-oss.git

# Each sync
git fetch upstream
git switch -c sync/upstream-YYYY-MM-DD origin/main
git merge upstream/main
# Resolve conflicts. The areas most likely to conflict are the agent backends,
# packages/shared/src/agent/core/pre-tool-use.ts, the session tool definitions,
# the Web UI server and the i18n locale files.
bun install
bun run typecheck:all && bun run test
git push origin sync/upstream-YYYY-MM-DD   # then open a pull request against main
```

To see what the fork adds on top of upstream, run `git log --oneline --no-merges upstream/main..origin/main`. To see what upstream has that the fork doesn't have yet, run `git log --oneline origin/main..upstream/main`.

## Contributing

Contributions are welcome. Before you open a pull request, read:

- [CONTRIBUTING.md](CONTRIBUTING.md) for setup, branch naming and the pull request process.
- [AGENTS.md](AGENTS.md) for repository conventions for coding agents and humans.
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- [SECURITY.md](SECURITY.md) to report a vulnerability. Please don't open a public issue for one.

Changes that are not specific to this fork are best proposed upstream, so everyone benefits.

## Security

- **Server secret environment.** The server consumes its token and Web UI secret environment variables at startup and removes them from the environment inherited by child processes. See [Keeping the token away from agents](#keeping-the-token-away-from-agents).
- **Local MCP server environment.** Local (stdio) MCP servers start with sensitive variables filtered out, such as `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, AWS keys, `GITHUB_TOKEN`, `GH_TOKEN`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `STRIPE_SECRET_KEY` and `NPM_TOKEN`. To pass a variable to one server, use the `env` field in that source's config.
- **Codex sandbox.** On supported Linux hosts, the Explore, Ask to Edit and Guarded profiles deny access to protected credential paths. Execute runs unsandboxed. On supported hosts, Codex utility requests use isolated ephemeral threads with no dynamic tools or environments attached. Muskeg Hub runs the utility turn only after the runtime acknowledges isolation. See [Native Codex provider](#native-codex-provider).
- **Desktop links.** Review and revoke saved external link schemes in **Settings → App → Allowed link schemes**. Choices are saved on this device per server. Revoked schemes and schemes covered by older saved choices prompt again.
- **Remote workspace access.** The desktop main process keeps saved remote server tokens out of workspace UI data and enforces saved TLS certificate pins for pinned connections. Workspace image reads validate resolved paths and recheck Private access where applicable. Desktop resource transfers verify that the source workspace is active and the destination is registered.
- **Web UI protection.** The Web UI enforces the WebSocket Origin check and login rate limiting described in [Web UI behind a reverse proxy](#web-ui-behind-a-reverse-proxy).

To report a vulnerability, see [SECURITY.md](SECURITY.md).

### Privacy

- **OAuth sign-in.** Providers redirect straight to the desktop app's loopback callback or to your Web UI's own `/api/oauth/callback`. No third-party relay sees your authorization codes or callback URLs.
- **Update checks.** The Windows installer and the Linux AppImage contact `github.com` and GitHub's release-asset CDN to check for and download updates. GitHub sees your IP address. No account, token or app data is sent. Turn off **Check for updates automatically** in Settings → App → About to stop the automatic checks, or set `MUSKEG_DISABLE_UPDATES=1` to stop all update checks.

## License

This project is licensed under the [Apache License 2.0](LICENSE), and the [NOTICE](NOTICE) file applies. The original work is copyright Craft Docs Ltd. The fork's changes are copyright PoCo Technologies Canada Ltd. and are released under the same license.

This project uses the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), which is subject to [Anthropic's Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms).

### Trademark

"Muskeg Hub" and the Muskeg Hub logos are trademarks of PoCo Technologies Canada Ltd. The Apache 2.0 license covers the code and grants no trademark rights. See [TRADEMARK.md](TRADEMARK.md) for what forks and redistributors may and may not do.
