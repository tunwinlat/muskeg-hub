# Codex runtime qualification

Run the fixture from a clean checkout on a disposable x64 Linux runner or an authorized x64 Windows client with a fresh test account. Use an English Windows image for the command diagnostic check. Use Bun 1.3.10 and the committed lockfile. The workflow runs only on pushes to the rehearsal branch. It grants read-only repository access and uses no vendor account.

```sh
bun install --frozen-lockfile --ignore-scripts
bun --no-env-file scripts/ci/codex-runtime-qualification.ts
```

On Windows 11, require a strict result for lab qualification.

```powershell
bun --no-env-file scripts/ci/codex-runtime-qualification.ts --require-mxc
```

Record the exact Windows edition, cumulative build, and token context. The pinned MXC SDK lists Windows 11 Process Isolation prerequisites including build 26100.9278 for 24H2 and 26200.9278 for 25H2. Use a currently patched client and its ordinary interactive token. The fixture uses the host's existing configuration and requests no elevation. [Pinned SDK platform requirements](https://github.com/microsoft/mxc/blob/d666552e8d88074f337ac522973341221f5f15cb/docs/backends/process-container/os-version-support.md)

The JSON receipt binds the source, platform package, executable, lockfile, and fixture. Each phase reports a separate result.

- `production-stdio` checks signed-out status through the application client. On Windows it checks that the application client's thread guard refuses execution.
- `vendor-stdio` verifies the pinned binary's isolated dynamic-tool acknowledgement through private pipes. An ephemeral turn uses a synthetic loopback model and two fixed callbacks bound to the originating thread and turn. The callback handlers live in this fixture.
- `strict-mxc` uses the explicit MXC backend and a fixed read-only profile. Two positive controls first prove that both fixture files are readable by the caller. The sandbox must then permit one file and refuse the explicit deny path with the child command’s access-denied diagnostic. An unavailable runtime reports `unavailable` and becomes a failure with `--require-mxc`. An unexpected launch failure fails either way. Linux reports `not-applicable`.

This covers the bundled dependency and a synthetic read policy. Signed installer identity, application execution admission, real tool dispatch, descendant drain and Windows 11 installed qualification each require separate evidence.
