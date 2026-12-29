# Antigravity and Muse Code preview

Use a trusted, single-user Linux workspace host. Desktop and Web UI run the provider on the workspace host. A Windows client can connect to a Linux workspace. Local Windows and macOS hosts cannot run these agents yet.

## Before connecting

- Settings can manage pinned official Linux x64 CLI versions when host management is authorized. Hub stores its downloads and verified runtime generations under the Hub profile's `native-runtimes` directory. It keeps the active version if download, verification, or startup checks fail.
- Existing vendor CLIs under `~/.local/bin`, `/usr/local/bin` or `/usr/bin` remain external installations. Update them using the vendor's own tooling.
- To enable remote runtime management on a trusted single-user server, set `MUSKEG_NATIVE_AGENT_MANAGEMENT_WORKSPACE` to the workspace ID in the host service's environment. Clients authenticated and attached to that workspace can install or update the host-wide runtime, remove native connections, and start supported vendor sign-in flows. The trusted local desktop window can manage its own local host.
- For remote Google sign-in behind a reverse proxy, require TLS on the public WebSocket listener and bind the Hub WebSocket backend to loopback. An SSH tunnel can also carry a loopback connection.
- The host needs `/usr/bin/bwrap` and working unprivileged user namespaces. Select a dedicated project directory outside the Hub profile. Use Execute mode in an ordinary chat. Private sessions are blocked. Leave attachments and team or project tools on a supported provider.
- The vendor account belongs to the OS user. Other workspaces and clients of this server may use the same login. Keep the host, installed CLI, vendor configuration, plugins and workspace trusted. Use a separate OS account for a separate identity.
- Vendor sessions and files can persist outside Hub. Review the vendor’s retention settings before sharing prompts or files.

## Managed versions

Hub uses a reviewed catalog of official versioned artifacts. Its updates become available when that catalog changes. Managed downloads use a pinned size and digest, validate the executable architecture, and check startup and protocol support inside an isolated Linux subprocess before activation. Vendor background updates are disabled during Hub launches. Windows and macOS entries supply version information while their managed startup gates are unavailable.

Review the [Google Antigravity terms](https://antigravity.google/terms/) or [Meta Model API terms](https://dev.meta.ai/legal/terms-of-service) before installing.

## Connect

Open **Settings → AI** and choose the provider. Check the host before starting login.

- [Google Antigravity](https://antigravity.google/docs/ide/extensions/acp/) needs `agy acp` with ACP v1. Use the Google browser flow from the local desktop when offered. On an authorized Linux x64 host running managed Antigravity 1.6.4, remote Settings can hand off sign-in to Google. Connect over TLS or a loopback tunnel, follow the Google link, and paste the returned authorization code or callback URL into Settings. Account persistence and model access inside the host sandbox remain unverified. An externally installed CLI can use an account already authenticated on the host.
- [Meta Muse Code](https://dev.meta.ai/docs/muse-code) needs `muse serve` with the experimental [account API](https://meta-models.github.io/muse-code-sdk/next/generated/msp/methods/account-loginstart/). Follow the verification link and enter the short-lived code only on the provider’s website. Authorized device sign-in creates missing owner-only configuration and data directories. Hub reports success after a fresh confined process can read the account and available models. [Muse host storage](https://meta-models.github.io/muse-code-sdk/1.4/guides/host-operations/#where-the-host-keeps-its-files)

Select a model returned by the provider and save. Setup does not submit a billable chat prompt. A provider can still deny access to a particular model. Removing a connection removes its Hub configuration and stored connection credentials. Running operations can finish, and future turns using the removed connection require an available connection. Use the vendor’s own account controls to sign out of the CLI itself.

## Scope of protection

An agent turn runs in a fresh Linux mount and process namespace with access to the selected project, system runtime files, the vendor profile and the network. Account and model checks, Muse device sign-in, and remote Antigravity authorization use a temporary working directory inside that filesystem boundary. Local Antigravity browser sign-in requires an authorized desktop attachment and runs under the host account to use its browser and credential services. The profile can contain credentials and hooks. Treat native tool execution as trusted code with those privileges. Network access and the shared vendor profile make this unsuitable for multiple tenants. Do not expose the host to untrusted users.

Hub only offers one-time approvals for recognized requests. Antigravity can request a relative single-file read or edit. Muse can request a relative single-file read. Unknown requests and persistent permission grants are refused. A vendor can still run its built-in tools within the mounted directories under its own rules.

## Acceptance checks

Use a disposable OS profile. Verify missing runtime, failed sign-in, cancellation, unsupported host, model discovery, one streamed response, one denied tool request, session recovery after restart and connection removal during a turn. Confirm changes of provider preserve project links and cannot reuse another vendor’s session. Run real provider prompts only with an authorized account and budget. Verify provider-side revocation and journal retention before considering Private support.
